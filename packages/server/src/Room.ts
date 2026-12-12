// A room (ADR-0001, ADR-0002, ADR-0009): a public (`@<domain>`) or
// contract-gated (`@<domain>!<authorization>`) chat whose sessions are members
// (an account as a handle, ADR-0008) logged in on a socket. Each message is
// signed by its sender and checked here before it is stored and relayed (and
// again by every reader); the history is kept in SQL behind `RoomHistory`, its
// newest page sent on joining, older pages on demand; a gated room's admission
// is checked at login and again while the session lasts. The socket speaks
// `@missiv/common`'s typed room frames.
//
// Decisions recorded here (ADR-0009 gives the shape):
// - In a gated room a session receives nothing until it is admitted: no roster,
//   no history, no broadcast (before, broadcasts were queued until login). Its
//   admission sends it the roster and the newest page.
// - `history` frames are not charged to the per-IP rate limiter (scrolling back
//   would trip it at once); each is one indexed read, at most 100 messages.
// - The contract's verdict is tri-state: a result that is not the expected one,
//   or a reverted call, refuses; an RPC that cannot be reached, or a chain not
//   configured, is unavailable (refused at login, kept at a re-check, logged).
// - A session demoted by a re-check is logged out (told `forbidden`, its own
//   `quit` sent to it, then to the others): to come back it logs in again,
//   which checks the contract again.
// - A logout in a gated room ends the session's reading too.
// - An admission the chain could not renew is tried again after
//   `min(TTL, 60 s)` (`admissionRetryAt`), never in a loop; a re-check that
//   comes back after the session changed member is dropped.
// - One `history` frame at a time per session (another, while one is read, is
//   refused `rate_limited`): it is not charged to the per-IP limiter.
// - A socket's attachment holds the session's own fields only (Cloudflare caps
//   it at 2 KiB); the room's identity is kept once by the platform
//   (`rememberIdentifier` / `recallIdentifier`), and each restored session's
//   room fields are rebuilt from it.
// - The server's timestamp never goes back within a room: the first message
//   after a start or a wake seeds it from the newest stored one.
import {AbstractServerObject, ServerObject, ServerObjectId} from './types.js';
import {SQLKeyDirectory} from './stores/sql/KeyDirectory.js';
import {RateLimiterClient} from './RateLimiter.js';
import {
	HEARTBEAT_PING,
	HEARTBEAT_PONG,
	MAX_ROOM_CONTENT_LENGTH,
	MAX_ROOM_HISTORY_PAGE,
	MESSAGE_ID_WINDOW_MS,
	ROOM_JOIN_PAGE,
	RoomClientFrameSchema,
	RoomNameSchema,
	ulidTime,
	verifyRoomMessage,
	type RoomMessage,
	type RoomMessageToSend,
	type RoomServerFrame,
} from '@missiv/common';
import {verifyRequestSignature} from 'delegated-identity';
import {Env} from './env.js';
import {identityFromEnv} from './identity.js';
import {recheckDomainUser} from './setup.js';
import {MissivError} from './errors.js';
import {createCurriedJSONRPC} from 'remote-procedure-call';
import {Methods} from 'eip-1193';
import {RemoteSQL} from 'remote-sql';
import type {RoomHistory} from './rooms/history.js';

export type Session = {
	/** what a login signature names: the server's origin and the room's path */
	serverOrigin: string;
	path: string;
	id: string;
	challenge: string;
	quit?: boolean;
	limiter?: RateLimiterClient;
	domain: string;
	authorization: string | undefined;
	/** a gated room's contract admitted this member (always false in a public room) */
	authorized: boolean;
	/** the member logged in: its account, its handle ('' for none), its key set's signing key and keyRef */
	address?: `0x${string}`;
	handle?: string;
	publicKey?: `0x${string}`;
	keyRef?: `0x${string}`;
	/** when the contract last admitted it (ms) */
	admittedAt?: number;
	/** the chain could not renew the admission: tried again from this time (ms) */
	admissionRetryAt?: number;
	/** a `history` frame of this session is being answered (in memory only) */
	readingHistory?: boolean;
};

/** What a socket carries through hibernation: the session's own fields (the room's are rebuilt from its identity). */
type HibernatedData = Pick<
	Session,
	'id' | 'challenge' | 'authorized' | 'address' | 'handle' | 'publicKey' | 'keyRef' | 'admittedAt' | 'admissionRetryAt'
> & {limiterId?: string};

/** A room's identity: its name, domain, authorization, the server's origin and the path a login signs. */
export type RoomIdentifier = {
	name: string;
	domain: string;
	authorization: string | undefined;
	serverOrigin: string;
	path: string;
};

/** A room's settings, from the deployment's environment (ADR-0009). */
export type RoomConfig = {historyLimit: number; admissionTTLMs: number; maxMessageLength: number};

function integerOf(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || value === '') {
		return fallback;
	}
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throw new Error(`${name} must be an integer from ${min} to ${max}, got ${value}`);
	}
	return parsed;
}

/** `ROOM_HISTORY_LIMIT` (10000, 0 for every message), `ROOM_ADMISSION_TTL_SECONDS` (60), `ROOM_MESSAGE_MAX_LENGTH` (1024). */
export function roomConfigFromEnv(env: Env): RoomConfig {
	return {
		historyLimit: integerOf('ROOM_HISTORY_LIMIT', env.ROOM_HISTORY_LIMIT, 10_000, 0, Number.MAX_SAFE_INTEGER),
		admissionTTLMs:
			integerOf('ROOM_ADMISSION_TTL_SECONDS', env.ROOM_ADMISSION_TTL_SECONDS, 60, 1, 7 * 24 * 3600) * 1000,
		maxMessageLength: integerOf(
			'ROOM_MESSAGE_MAX_LENGTH',
			env.ROOM_MESSAGE_MAX_LENGTH,
			1024,
			1,
			MAX_ROOM_CONTENT_LENGTH,
		),
	};
}

/** A contract's verdict on a member: admitted, refused, or unavailable (no verdict: the chain could not be asked). */
export type Admission = 'admitted' | 'refused' | 'unavailable';

/** The handle a room naming `(handle)` requires: 32 bytes as 64 lowercase hex characters. */
const HANDLE_BYTES32 = /^[0-9a-f]{64}$/;

function randomHex(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

export abstract class Room<CustomEnv extends Env> extends AbstractServerObject {
	lastTimestamp: number = 0;
	sessions: Map<WebSocket, Session> = new Map();

	dbStorage!: SQLKeyDirectory; // set in instantiate
	env: CustomEnv;
	identifier: RoomIdentifier | undefined;

	abstract getDB(env: Env): RemoteSQL;
	abstract getRateLimiter(env: Env, idOrName: ServerObjectId | string): ServerObject;
	/** where this room's messages are kept (ADR-0009) */
	abstract getRoomHistory(): RoomHistory;
	/** run `sweepAdmissions` at `at` (ms), replacing any earlier plan; none when undefined */
	abstract scheduleSweep(at: number | undefined): void;
	/** keep the room's identity where a wake finds it (a platform that hibernates); nothing by default */
	rememberIdentifier(_identifier: RoomIdentifier): void {}
	/** the room's identity kept by `rememberIdentifier`, if any */
	recallIdentifier(): RoomIdentifier | undefined {
		return undefined;
	}

	constructor(env: CustomEnv) {
		super();
		this.env = env;
	}

	// as this is an abstract class, we defer instantiation logic to the subclass
	instantiate() {
		const db = this.getDB(this.env);
		this.dbStorage = new SQLKeyDirectory(db);

		// the room's identity, as kept before an eviction, for the sockets it still holds (an alarm after an
		// eviction has no request); with none, the next connection names it afresh
		if (this.getWebSockets().length > 0) {
			this.identifier ??= this.recallIdentifier();
		}
		const room = this.identifier;
		this.getWebSockets().forEach((webSocket) => {
			// The constructor may have been called when waking up from hibernation, so the
			// sessions come back from their sockets' attachments (Cloudflare; a process does
			// not hibernate and has none).
			const hibernated = this.retrieveSocketData(webSocket) as HibernatedData | undefined;
			if (!hibernated || !hibernated.id || !room) {
				return;
			}
			const {limiterId, ...session} = hibernated;
			const limiter = limiterId
				? new RateLimiterClient(
						() => this.getRateLimiter(this.env, limiterId),
						(err: any) => webSocket.close(1011, err.stack),
					)
				: undefined;
			this.sessions.set(webSocket, {
				...session,
				authorized: !!session.authorized,
				domain: room.domain,
				authorization: room.authorization,
				serverOrigin: room.serverOrigin,
				path: room.path,
				limiter,
			});
		});
	}

	/**
	 * Check a connection request for this room and learn the room from it (its
	 * name, domain, authorization, the server's origin and the path a login
	 * signs): an error response, or undefined when the socket may be upgraded.
	 */
	prepareConnection(request: Request): Response | undefined {
		const name = decodeURIComponent(request.url.split('/').slice(-2)[0]);
		if (this.identifier && this.sessions.size === 0) {
			// no session holds the room's identity: this connection names it afresh (its origin and path)
			this.identifier = undefined;
		}
		if (!this.identifier) {
			const parts = name.slice(1).split('!');
			if (!RoomNameSchema.safeParse(name).success || parts.length > 2 || parts.some((part) => part === '')) {
				return new Response(`Invalid Room Name: ${name} (@<domain> or @<domain>!<authorization>)`, {status: 400});
			}
			const [domain, authorization] = parts;
			const url = new URL(request.url);
			// the host the client addressed: an upgrade's URL may be rebuilt on a default
			// host by the platform (node-ws does), its Host header is not
			const host = request.headers.get('host') || url.host;
			this.identifier = {
				name,
				domain,
				authorization: authorization || undefined,
				serverOrigin: this.env.SERVER_ORIGIN || `${url.protocol}//${host}`,
				path: url.pathname,
			};
			this.rememberIdentifier(this.identifier);
		} else if (this.identifier.name !== name) {
			return new Response(`Room name mismatch: ${this.identifier.name} !== ${name}`, {status: 400});
		}
		return undefined;
	}

	// Handle HTTP requests from clients.
	async fetch(request: Request): Promise<Response> {
		if (request.url.endsWith('/ws')) {
			const refused = this.prepareConnection(request);
			if (refused) {
				return refused;
			}
			return this.upgradeWebsocket(request);
		}

		return new Response('not found', {status: 404});
	}

	private config(): RoomConfig {
		return roomConfigFromEnv(this.env);
	}

	/** whether `session` may read: any session of a public room, an admitted one of a gated room */
	private reads(session: Session): boolean {
		return !session.authorization || session.authorized;
	}

	/** a frame to one socket, if its session may read */
	private deliver(session: Session, ws: WebSocket, frame: string | RoomServerFrame) {
		if (this.reads(session)) {
			ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
		}
	}

	send(ws: WebSocket, frame: RoomServerFrame) {
		ws.send(JSON.stringify(frame));
	}

	/** what a socket's attachment keeps of its session: its own fields only (the room's identity is kept once) */
	private persist(ws: WebSocket, session: Session, limiterId?: string) {
		// every field named, an absent one as undefined: an attachment is merged, not replaced
		const data: HibernatedData = {
			id: session.id,
			challenge: session.challenge,
			authorized: session.authorized,
			address: session.address,
			handle: session.handle,
			publicKey: session.publicKey,
			keyRef: session.keyRef,
			admittedAt: session.admittedAt,
			admissionRetryAt: session.admissionRetryAt,
			...(limiterId !== undefined ? {limiterId} : {}),
		};
		this.saveSocketData(ws, data);
	}

	async webSocketOpen(ws: WebSocket, metadata: {ip?: string}) {
		if (!this.identifier) {
			throw new Error(`Room identifier is not set`);
		}
		const challenge = randomHex();
		const id = randomHex();

		// the rate limiter of the client's IP
		const limiterId = metadata.ip || 'no-ip';
		if (!metadata.ip) {
			console.warn(`no ip`);
		}
		const limiter = new RateLimiterClient(
			() => this.getRateLimiter(this.env, limiterId),
			(err: any) => ws.close(1011, err.stack),
		);

		const session: Session = {
			limiter,
			challenge,
			id,
			domain: this.identifier.domain,
			authorization: this.identifier.authorization,
			authorized: false,
			serverOrigin: this.identifier.serverOrigin,
			path: this.identifier.path,
		};
		this.persist(ws, session, limiterId);
		this.sessions.set(ws, session);

		// a public room's reader sees the roster and the newest page at once; a gated
		// room's, once admitted
		await this.welcome(ws, session);
		// the challenge a login signs (fresh per socket, so a login cannot be replayed)
		this.send(ws, {type: 'challenge', challenge, id});
	}

	/** the roster and the newest page, to a session that may read */
	private async welcome(ws: WebSocket, session: Session) {
		if (!this.reads(session)) {
			return;
		}
		for (const [otherWS, other] of this.sessions) {
			if (otherWS !== ws && other.address && other.publicKey && this.reads(other)) {
				this.deliver(session, ws, {
					type: 'joined',
					address: other.address,
					handle: other.handle ?? '',
					id: other.id,
					publicKey: other.publicKey,
				});
			}
		}
		const page = await this.getRoomHistory().page(this.identifier!.name, {limit: ROOM_JOIN_PAGE});
		this.deliver(session, ws, {type: 'history', messages: page.messages, hasMore: page.hasMore});
	}

	async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string) {
		if (message === HEARTBEAT_PING) {
			// the heartbeat (`@missiv/common`'s heartbeat.ts), ahead of the rate limiter. On
			// Cloudflare the object's WebSocket auto-response answers it and it never gets here.
			ws.send(HEARTBEAT_PONG);
			return;
		}
		try {
			const session = this.sessions.get(ws);
			if (!session) {
				// This should never happen.
				console.error('WebSocket message received for unknown client.');
				this.send(ws, {type: 'error', error: 'WebSocket message received for unknown client.', code: 'internal'});
				ws.close(1011, 'WebSocket broken.');
				return;
			}
			if (session.quit) {
				ws.close(1011, 'WebSocket broken.');
				return;
			}

			let json: unknown;
			try {
				json = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
			} catch {
				this.send(ws, {type: 'error', error: 'expected a JSON frame', code: 'invalid_request'});
				return;
			}
			const parsed = RoomClientFrameSchema.safeParse(json);
			if (!parsed.success) {
				const messageID = (json as {message?: {messageID?: unknown}})?.message?.messageID;
				this.send(ws, {
					type: 'error',
					error: `invalid frame: ${parsed.error.issues.map((i) => i.message).join(', ')}`,
					code: 'invalid_request',
					...(typeof messageID === 'string' ? {messageID} : {}),
				});
				return;
			}
			const frame = parsed.data;

			if (frame.type === 'history') {
				// a read, not charged to the rate limiter
				await this.answerHistory(ws, session, frame);
				return;
			}

			// Check if the user is over their rate limit and reject the frame if so.
			if (session.limiter && !session.limiter.checkLimit()) {
				this.send(ws, {
					type: 'error',
					error: 'Your IP is being rate-limited, please try again later.',
					code: 'rate_limited',
					...(frame.type === 'message' ? {messageID: frame.message.messageID} : {}),
				});
				return;
			}

			switch (frame.type) {
				case 'login':
					await this.login(ws, session, frame);
					return;
				case 'logout':
					if (session.address) {
						this.logout(ws, session);
					}
					return;
				case 'message':
					await this.receive(ws, session, frame.message);
					return;
			}
		} catch (err: any) {
			// the detail goes to the log; the client learns only that it failed
			console.error(err);
			this.send(ws, {type: 'error', error: 'internal error', code: 'internal'});
		}
	}

	private async answerHistory(ws: WebSocket, session: Session, frame: {before?: number; limit?: number}) {
		if (!this.reads(session)) {
			this.send(ws, {type: 'error', error: 'Not authorized in this room', code: 'forbidden'});
			return;
		}
		if (session.readingHistory) {
			this.send(ws, {type: 'error', error: 'one history page at a time', code: 'rate_limited'});
			return;
		}
		session.readingHistory = true;
		const limit = Math.min(frame.limit ?? MAX_ROOM_HISTORY_PAGE, MAX_ROOM_HISTORY_PAGE);
		let page: {messages: RoomMessage[]; hasMore: boolean};
		try {
			page = await this.getRoomHistory().page(this.identifier!.name, {before: frame.before, limit});
		} finally {
			session.readingHistory = false;
		}
		this.send(ws, {
			type: 'history',
			messages: page.messages,
			hasMore: page.hasMore,
			...(frame.before !== undefined ? {before: frame.before} : {}),
		});
	}

	/**
	 * A message from a logged-in member (admitted, in a gated room, its
	 * admission renewed when older than the TTL): its room, domain, sender,
	 * handle and key set the session's, its length within the limit, its
	 * messageID's time within the window, its signature valid for the session's
	 * signing key; then stored, and relayed to every reader (a retry answers the
	 * stored message to its sender only).
	 */
	private async receive(ws: WebSocket, session: Session, message: RoomMessageToSend) {
		const refuse = (code: string, error: string, extra: object = {}) =>
			this.send(ws, {type: 'error', error, code, messageID: message.messageID, ...extra});
		if (!session.address) {
			refuse('unauthenticated', 'Not Logged In!');
			return;
		}
		if (session.authorization) {
			if (!session.authorized) {
				refuse('forbidden', 'Not authorized in this room');
				return;
			}
			if (!(await this.ensureAdmitted(ws, session))) {
				return;
			}
		}
		const room = this.identifier!;
		if (message.room !== room.name || message.domain !== room.domain) {
			refuse('invalid_request', 'the message is for another room');
			return;
		}
		if (
			message.sender !== session.address ||
			message.senderHandle !== (session.handle ?? '') ||
			message.senderKeyRef !== session.keyRef
		) {
			refuse('forbidden', 'the message is not from the member logged in on this socket');
			return;
		}
		const config = this.config();
		if (message.content.length === 0 || message.content.length > config.maxMessageLength) {
			refuse('invalid_request', `a room message holds 1 to ${config.maxMessageLength} characters`);
			return;
		}
		const now = Date.now();
		if (!(Math.abs(ulidTime(message.messageID) - now) <= MESSAGE_ID_WINDOW_MS)) {
			refuse('stale', 'the messageID is outside the accepted window: sign the message again', {
				details: {serverTime: now},
			});
			return;
		}
		if (!session.publicKey || !(await verifyRoomMessage(message, session.publicKey))) {
			refuse('forbidden', "the message's signature does not verify against its sender's key set");
			return;
		}
		// the server's time, never going back within this room (seeded from the newest stored after a start or a wake)
		if (this.lastTimestamp === 0) {
			const newest = await this.getRoomHistory().page(room.name, {limit: 1});
			this.lastTimestamp = Math.max(this.lastTimestamp, newest.messages[0]?.serverTimestamp ?? 0);
		}
		const timestamp = Math.max(now, this.lastTimestamp + 1);
		this.lastTimestamp = timestamp;
		const result = await this.getRoomHistory().append(room.name, message, timestamp, config.historyLimit);
		if (result.status === 'conflict') {
			refuse('conflict', 'another message is stored under this messageID');
			return;
		}
		if (result.status === 'duplicate') {
			this.send(ws, {type: 'message', message: result.message});
			return;
		}
		this.broadcast({type: 'message', message: result.message});
	}

	/**
	 * A login: the signing key of the address's current key set in the room's
	 * domain signed the challenge (delegated-identity's Ed25519 envelope), and,
	 * in a contract-gated room, the contract admits the member (the account as
	 * the handle). Nothing about the session changes unless both hold: a
	 * refused login leaves it as it was.
	 */
	async login(ws: WebSocket, session: Session, frame: {address: `0x${string}`; handle?: string; signature: string}) {
		const handle = frame.handle ?? '';
		if (session.authorization?.includes('(handle)') && !HANDLE_BYTES32.test(handle)) {
			this.send(ws, {
				type: 'error',
				error: 'this room admits a handle of 32 bytes (64 lowercase hex characters)',
				code: 'invalid_request',
			});
			return;
		}
		const address = frame.address.toLowerCase() as `0x${string}`;
		const {domainUser} = await this.dbStorage.getDomainUser(session.domain, address);
		if (!domainUser) {
			this.send(ws, {type: 'error', error: `User not found on domain: ${session.domain}`, code: 'unauthenticated'});
			return;
		}
		const checked = await verifyRequestSignature({
			serverOrigin: session.serverOrigin,
			method: 'GET',
			path: session.path,
			body: session.challenge,
			signature: frame.signature,
			publicKey: domainUser.keySet.signing.publicKey,
		});
		if (!checked.ok) {
			this.send(ws, {type: 'error', error: 'Invalid signature', code: 'unauthenticated'});
			return;
		}
		if (session.address === domainUser.user && (session.handle ?? '') === handle) {
			return;
		}
		// a contract account checked again on its identity chain, as a session's opening is (ADR-0007)
		try {
			await recheckDomainUser(identityFromEnv(this.env), domainUser, this.dbStorage);
		} catch (err) {
			if (err instanceof MissivError) {
				this.send(ws, {type: 'error', error: err.message, code: err.code});
				return;
			}
			throw err;
		}

		const wasReading = this.reads(session);
		if (session.authorization) {
			const admission = await this.admission(session.authorization, domainUser.user, handle);
			if (admission !== 'admitted') {
				this.send(
					ws,
					admission === 'refused'
						? {type: 'error', error: 'authorization not passed', code: 'forbidden'}
						: {type: 'error', error: "the room's chain cannot be read now: try again", code: 'unavailable'},
				);
				return;
			}
		}

		if (session.address) {
			this.broadcast({type: 'quit', address: session.address, handle: session.handle ?? '', id: session.id});
		}
		session.address = domainUser.user;
		session.handle = handle;
		session.publicKey = domainUser.keySet.signing.publicKey;
		session.keyRef = domainUser.keyRef;
		if (session.authorization) {
			session.authorized = true;
			session.admittedAt = Date.now();
			delete session.admissionRetryAt;
		}
		this.persist(ws, session);

		if (!wasReading) {
			// admitted: the roster and the newest page, as a public room's reader gets them on opening
			await this.welcome(ws, session);
		}
		this.broadcast({
			type: 'joined',
			address: session.address,
			handle,
			id: session.id,
			publicKey: session.publicKey,
		});
		this.planSweep();
	}

	/** End the member's login (in a gated room its reading too); the room is told it quit. */
	private logout(ws: WebSocket, session: Session) {
		const quit: RoomServerFrame = {
			type: 'quit',
			address: session.address!,
			handle: session.handle ?? '',
			id: session.id,
		};
		// to itself first: a gated room's session no longer reads once logged out
		this.send(ws, quit);
		delete session.address;
		delete session.handle;
		delete session.publicKey;
		delete session.keyRef;
		delete session.admittedAt;
		delete session.admissionRetryAt;
		session.authorized = false;
		this.persist(ws, session);
		this.broadcast(quit, ws);
		this.planSweep();
	}

	/** when a session's admission is due again: its TTL past, or (the chain unavailable) its retry time */
	private admissionDue(session: Session): number {
		return Math.max((session.admittedAt ?? 0) + this.config().admissionTTLMs, session.admissionRetryAt ?? 0);
	}

	/**
	 * In a gated room, a logged-in member's admission, renewed when due (its TTL
	 * past): true while it holds (or the chain cannot say: tried again after
	 * `min(TTL, 60 s)`), false once the contract refused it, the session then
	 * demoted (logged out, told `forbidden`). A verdict that comes back after the
	 * session changed member (a logout, another login) is dropped.
	 */
	async ensureAdmitted(ws: WebSocket, session: Session, now: number = Date.now()): Promise<boolean> {
		if (!session.authorization || !session.address) {
			return true;
		}
		if (now < this.admissionDue(session)) {
			return true;
		}
		const asked = {address: session.address, handle: session.handle ?? '', admittedAt: session.admittedAt};
		const admission = await this.admission(session.authorization, asked.address, asked.handle);
		if (
			session.address !== asked.address ||
			(session.handle ?? '') !== asked.handle ||
			session.admittedAt !== asked.admittedAt ||
			!session.authorized
		) {
			// the session is another member now (or none), or was admitted again meanwhile: this verdict is stale
			return true;
		}
		if (admission === 'admitted') {
			session.admittedAt = Date.now();
			delete session.admissionRetryAt;
			this.persist(ws, session);
			return true;
		}
		if (admission === 'unavailable') {
			console.error(
				`room ${this.identifier?.name}: admission of ${asked.address} not renewed, the chain is unavailable`,
			);
			session.admissionRetryAt = Date.now() + Math.min(this.config().admissionTTLMs, 60_000);
			this.persist(ws, session);
			return true;
		}
		this.send(ws, {type: 'error', error: 'no longer admitted to this room', code: 'forbidden'});
		this.logout(ws, session);
		return false;
	}

	/** Renew every admission of the room that is due (the sweep for sessions that only read), then plan the next sweep. */
	async sweepAdmissions(now: number = Date.now()): Promise<void> {
		const due = [...this.sessions].filter(
			([, session]) =>
				session.authorization && session.address && session.authorized && now >= this.admissionDue(session),
		);
		await Promise.all(due.map(([ws, session]) => this.ensureAdmitted(ws, session, now)));
		this.planSweep();
	}

	/** The next sweep: when the soonest admission of the room is due, at least a second away; none without one. */
	planSweep() {
		if (!this.identifier?.authorization) {
			return;
		}
		let next: number | undefined;
		for (const session of this.sessions.values()) {
			if (session.address && session.authorized) {
				const due = this.admissionDue(session);
				next = next === undefined ? due : Math.min(next, due);
			}
		}
		this.scheduleSweep(next === undefined ? undefined : Math.max(next, Date.now() + 1000));
	}

	/**
	 * Whether the room's contract admits the member: an `eth_call` of the
	 * authorization's call data, `(address)` replaced by the account (20 bytes)
	 * and `(handle)` by the handle (32 bytes), against the chain configured as
	 * `CHAIN_<chainId>`, must return the expected result. A malformed
	 * authorization, another result or a reverted call refuses; a chain not
	 * configured or an RPC that cannot be reached is `unavailable`.
	 */
	async admission(authorization: string, address: `0x${string}`, handle: string): Promise<Admission> {
		const [chainId, contractAddress, callData, expectedResult] = authorization.split(':');
		if (!contractAddress || !callData || !expectedResult) {
			console.error(`room authorization malformed: ${authorization}`);
			return 'refused';
		}
		const chainURL = this.env[`CHAIN_${chainId}`];
		if (!chainURL) {
			console.error(`room authorization: chain ${chainId} not configured (CHAIN_${chainId})`);
			return 'unavailable';
		}
		try {
			const rpc = createCurriedJSONRPC<Methods>(chainURL);
			const response = await rpc.call('eth_call')([
				{
					to: contractAddress as `0x${string}`,
					data: callData.replaceAll('(address)', address.slice(2)).replaceAll('(handle)', handle) as `0x${string}`,
				},
			]);
			if (!response.success) {
				const error = response.error as {code?: number; message?: string} | undefined;
				const reverted = error?.code === 3 || /revert/i.test(String(error?.message ?? ''));
				if (!reverted) {
					console.error(`room authorization: eth_call failed`, response.error);
				}
				return reverted ? 'refused' : 'unavailable';
			}
			return String(response.value).toLowerCase() === expectedResult.toLowerCase() ? 'admitted' : 'refused';
		} catch (err) {
			console.error(`room authorization: eth_call failed`, err);
			return 'unavailable';
		}
	}

	// On "close" and "error" events, remove the WebSocket from the sessions list and broadcast
	// a quit message.
	async closeOrErrorHandler(ws: WebSocket) {
		const session = this.sessions.get(ws);
		if (session) {
			session.quit = true;
			this.sessions.delete(ws);
			if (session.address) {
				this.broadcast({type: 'quit', address: session.address, handle: session.handle ?? '', id: session.id});
			}
			this.planSweep();
		}
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
		this.closeOrErrorHandler(ws);
	}

	async webSocketError(ws: WebSocket, error: unknown) {
		console.error(`websocket error`, error);
		this.closeOrErrorHandler(ws);
	}

	/** A frame to every session that may read (but `except`). */
	broadcast(frame: string | RoomServerFrame, except?: WebSocket) {
		const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
		const quitters: Session[] = [];
		this.sessions.forEach((session, ws) => {
			if (ws === except) {
				return;
			}
			try {
				this.deliver(session, ws, data);
			} catch (err) {
				// Whoops, this connection is dead. Remove it from the map and arrange to notify
				// everyone below.
				session.quit = true;
				quitters.push(session);
				this.sessions.delete(ws);
			}
		});
		quitters.forEach((quitter) => {
			if (quitter.address) {
				this.broadcast({type: 'quit', address: quitter.address, handle: quitter.handle ?? '', id: quitter.id});
			}
		});
	}
}
