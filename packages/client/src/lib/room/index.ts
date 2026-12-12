import type { MissivRegistration, MissivRegistrationStore } from '$lib/registration/index.js';
import { activeStore, type StoreError } from '$lib/utils/lifecycle.js';
import { signRequest } from 'delegated-identity';
import {
	HEARTBEAT_CLOSE_TIMEOUT,
	HEARTBEAT_PONG,
	HEARTBEAT_TIMEOUT_REASON,
	domainOfRoom,
	newULID,
	serverOriginOf,
	signRoomMessage,
	ulidAt,
	type RoomClientFrame,
	type RoomMessage,
	type RoomMessageToSend,
	type RoomServerFrame
} from '@missiv/common';
import { API, toPrivateKey, type FetchFunction } from '$lib/API.js';
import { startHeartbeat, type Heartbeat } from '$lib/utils/heartbeat.js';
import { keyRefOf, openRoomMessage, publicKeySetOf } from '$lib/messages.js';
import { checkSenderHandle, type HandleResolver, type HandleStatus } from '$lib/handles.js';

/**
 * A room message (ADR-0009), signed by its sender and checked here, each on its
 * own: its `content`, or `error` (`unverified`: not signed by its sender's key
 * set). Content is in clear (a room is gated, not encrypted). A message of
 * ours is `pending` until the room relays it back (by messageID), or `failed`
 * with the room's error.
 */
export type ChatMessage = {
	messageID: string;
	/** the sender's account */
	from: string;
	/** the sender's handle ('' for none, ADR-0008) */
	handle: string;
	content?: string;
	error?: { code: 'unverified'; message: string };
	/** the app's handle resolver's verdict on `handle` (a message with one) */
	senderHandleStatus?: HandleStatus;
	/** its place in the room, and the server's time (absent while pending) */
	seq?: number;
	timestamp?: number;
	pending?: boolean;
	failed?: StoreError;
};
/** A session in the room, as a member (an account as a handle); one account may have several (tabs, devices, handles). */
export type ChatUser = { address: string; handle: string; id: string };

type Connected = {
	/** in seq order, oldest first; ours still pending last */
	messages: ChatMessage[];
	users: ChatUser[];
	/**
	 * The newest page the room sent this socket (on opening; in a gated room on
	 * the admission) has arrived and every message in it is opened and shown,
	 * an empty room's included. False from each socket open until then; in a
	 * gated room also while not admitted and again from its own `quit` (a
	 * logout or a demotion) until the next admission's page. Live messages,
	 * presence and `loadOlder` pages leave it as it is. Once true, `messages`
	 * holds the newest page (and any older pages loaded since) and `hasOlder`
	 * is the room's answer for the oldest page shown. In a gated room, read it
	 * with `loginStatus`.
	 */
	historyLoaded: boolean;
	/** older messages remain in the room's history (`loadOlder`), as of the last page shown */
	hasOlder: boolean;
	loadingOlder?: boolean;
};

export type Room = {
	// the last error, in any step: a disconnection, a refused login, a refused message
	error?: StoreError;
} & (
	| // connecting (or reconnecting) the socket
	{
			step: 'Connecting';
			address: string | undefined;
	  }
	// connected with no registered account: messages can be read (a public room), not sent
	| ({ step: 'Connected'; address: undefined; loginStatus: 'NoAccount' } & Connected)
	// connected, not logged in; `session` once the room sent its challenge
	| ({
			step: 'Connected';
			address: string;
			loginStatus: 'LoggedOut';
			session?: { id: string; challenge: string };
			loggingIn?: boolean;
	  } & Connected)
	// logged in: messages sent are the member's (the account as `handle`)
	| ({
			step: 'Connected';
			address: string;
			loginStatus: 'LoggedIn';
			session: { id: string; challenge: string };
			loggingOut?: boolean;
	  } & Connected)
);

/** What `openRoom` needs of a WebSocket: the browser's, or a test's. */
export type RoomSocket = {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'open' | 'close' | 'message', listener: (event: any) => void): void;
	removeEventListener(type: 'open' | 'close' | 'message', listener: (event: any) => void): void;
};

const MAX_RECONNECT_DELAY_MS = 30_000;

/** The room name a room socket's URL names (`.../room/<name>/ws`). */
function roomNameOf(url: string): string {
	const segments = new URL(url).pathname.split('/');
	return decodeURIComponent(segments[segments.length - 2] ?? '');
}

/**
 * A room: one socket while subscribed, for the registration's current account
 * (another account gets a new socket, so a fresh challenge), logged in as
 * `handle` ('' by default: the account itself; a contract-gated room whose
 * call names `(handle)` admits a 32-byte handle, 64 hex characters). On
 * opening (a gated room: once admitted) the room sends its newest page,
 * `historyLoaded` once it is opened and shown (an empty room's included);
 * `loadOlder()` asks for the page before the oldest shown. Each message is
 * checked on its own (`openRoomMessage`: the sender's key set by keyRef
 * through `getKeySet` at `endpoint`, its signature, and with `handles` its
 * sender handle). A lost socket is reconnected, with a fresh challenge and a
 * new login; every error the room sends is shown, and a member the contract
 * stops admitting is logged out. An open socket sends a heartbeat `ping`
 * every `heartbeatIntervalMs` (default 30 s); when no frame arrives within
 * `heartbeatTimeoutMs` (default 10 s) of one, the socket is given up (closed
 * `heartbeat-timeout`) and reconnected as a lost one.
 */
export function openRoom(params: {
	url: string;
	registration: MissivRegistrationStore;
	/** the account's handle in this room (default '') */
	handle?: string;
	/** the app's truth of who holds a handle, for the messages' `senderHandleStatus` */
	handles?: HandleResolver;
	/** where key sets are read (`getKeySet`); by default the room URL's origin */
	endpoint?: string;
	/** the fetch the API calls go through (the in-process server in tests) */
	fetch?: FetchFunction;
	autoLogin?: boolean;
	/** how a socket is made (default: `new WebSocket(url)`) */
	createWebSocket?: (url: string) => RoomSocket;
	/** the first reconnection delay, doubled each failure up to 30 s (default 1 s) */
	reconnectDelayMs?: number;
	/** how often an open socket sends its heartbeat `ping` (default 30 s) */
	heartbeatIntervalMs?: number;
	/** how long it waits for a frame after a `ping` before it gives the socket up (default 10 s) */
	heartbeatTimeoutMs?: number;
}) {
	const createWebSocket =
		params.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as RoomSocket);
	const baseDelay = params.reconnectDelayMs ?? 1000;
	const api = new API(
		params.endpoint ?? serverOriginOf(params.url),
		params.fetch ? { fetch: params.fetch } : undefined
	);
	const roomName = roomNameOf(params.url);
	const domain = domainOfRoom(roomName);
	/** a contract-gated room (`@<domain>!<authorization>`): read only while admitted */
	const gated = roomName.includes('!');
	const handle = params.handle ?? '';

	/** the current run's actions, while subscribed */
	let current:
		| {
				login(): Promise<void>;
				logout(): void;
				send(content: string): Promise<void>;
				loadOlder(): void;
				forceClose(): void;
		  }
		| undefined;

	const store = activeStore<MissivRegistration, Room>({
		source: params.registration,
		key: (registration) => (registration.step === 'Registered' ? registration.address : ''),
		initial: { step: 'Connecting', address: undefined },
		run(registration, ctx) {
			const account =
				registration.step === 'Registered'
					? { address: registration.address, keySet: registration.keySet }
					: undefined;
			const address = account?.address;
			let websocket: RoomSocket | undefined;
			let session: { id: string; challenge: string } | undefined;
			let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
			let heartbeat: Heartbeat | undefined;
			let failures = 0;
			/** this socket's messages, opened, by seq; ours not yet relayed, in order */
			let shown = new Map<number, ChatMessage>();
			let pending: ChatMessage[] = [];
			/** the composed messages awaiting their relay, by messageID (a `stale` refusal composes again) */
			let outgoing = new Map<string, RoomMessageToSend>();
			let hasOlder = false;
			/** the newest page is opened and shown (`historyLoaded`) */
			let historyLoaded = false;
			/** counts the newest pages received on this socket (and its own quits in a gated room): only the last one's opening counts */
			let newestPage = 0;
			let oldestAsked: number | undefined;
			/** each socket's messages opened in their arrival order per socket, so a stale one never lands */
			let generation = 0;

			const withoutSession = (users: ChatUser[], id: string) => users.filter((u) => u.id !== id);

			function connected() {
				const room = ctx.get();
				return room.step === 'Connected' ? room : undefined;
			}

			/** the messages to show: the opened ones in seq order, then ours pending */
			function publish(extra: Partial<Connected> & { error?: StoreError } = {}) {
				const room = connected();
				if (!room || !ctx.active) return;
				const messages = [...shown.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
				ctx.set({
					...room,
					messages: [...messages, ...pending],
					hasOlder,
					historyLoaded,
					...extra
				} as Room);
			}

			/**
			 * open received messages (each on its own), then show them; ours leave the pending list.
			 * A page (`newest`, or `older`: the one `loadOlder` asked for) names the newest page it
			 * follows (`newestPage`) and the room's `hasMore`; once opened it is shown only if no newer
			 * newest page came meanwhile (it may not join that one), and then sets `hasOlder`, so
			 * `hasOlder` is published with the page it describes.
			 */
			async function receive(
				messages: RoomMessage[],
				options: {
					newest?: { page: number; hasMore: boolean };
					older?: { page: number; hasMore: boolean };
				} = {}
			) {
				const run = generation;
				const opened = await Promise.allSettled(
					messages.map((message) =>
						openRoomMessage(message, api, params.registration.identity, params.handles, {
							room: roomName
						})
					)
				);
				if (run !== generation || !ctx.active) return;
				const page = options.newest ?? options.older;
				if (page && page.page !== newestPage) {
					// a newer newest page came while this one was opened: it is the one shown (loadingOlder ends with it)
					return;
				}
				if (options.newest) {
					// the newest page (on opening, or on an admission after a demotion): what was shown below it goes,
					// so `loadOlder` pages back from it with no gap; a live message above it (opened first) stays
					// (an empty page keeps all: the room had nothing when it was read, so all shown came later)
					const floor = messages[0]?.seq;
					if (floor !== undefined)
						for (const seq of [...shown.keys()]) if (seq < floor) shown.delete(seq);
				}
				opened.forEach((result, i) => {
					const message = messages[i];
					const chat: ChatMessage = {
						messageID: message.messageID,
						from: message.sender,
						handle: message.senderHandle,
						seq: message.seq,
						timestamp: message.serverTimestamp,
						...(result.status === 'fulfilled'
							? result.value.error
								? { error: result.value.error }
								: {
										content: result.value.content,
										...(result.value.senderHandleStatus
											? { senderHandleStatus: result.value.senderHandleStatus }
											: {})
									}
							: { error: { code: 'unverified', message: 'this message could not be checked' } })
					};
					shown.set(message.seq, chat);
					pending = pending.filter((p) => p.messageID !== message.messageID);
					outgoing.delete(message.messageID);
				});
				if (page) hasOlder = page.hasMore;
				if (options.newest) historyLoaded = true;
				const failure = opened.find((result) => result.status === 'rejected');
				publish({
					// `loadingOlder` ends once its page is shown (so a scroll asks from its oldest), or with
					// the newest page that overtook it
					...(page ? { loadingOlder: false } : {}),
					...(failure?.status === 'rejected'
						? { error: { message: 'failed to check a room message', cause: failure.reason } }
						: {})
				});
			}

			function onOpen() {
				failures = 0;
				generation++;
				shown = new Map();
				// ours not relayed before the socket was lost: failed (one the room stored shows from its history)
				pending = pending.map((p) =>
					p.pending
						? {
								...p,
								pending: false,
								failed: { message: 'disconnected before the room relayed it' }
							}
						: p
				);
				outgoing = new Map();
				hasOlder = false;
				historyLoaded = false;
				newestPage++;
				oldestAsked = undefined;
				const ws = websocket;
				heartbeat?.stop();
				heartbeat = ws
					? startHeartbeat({
							send: (data) => ws.send(data),
							onTimeout() {
								if (ws !== websocket) return;
								ws.close(HEARTBEAT_CLOSE_TIMEOUT, HEARTBEAT_TIMEOUT_REASON);
								// its close event may come much later (a dead network): lost now
								onClose();
							},
							intervalMs: params.heartbeatIntervalMs,
							timeoutMs: params.heartbeatTimeoutMs
						})
					: undefined;
				ctx.set(
					address
						? {
								step: 'Connected',
								loginStatus: 'LoggedOut',
								address,
								messages: [],
								users: [],
								hasOlder: false,
								historyLoaded: false
							}
						: {
								step: 'Connected',
								loginStatus: 'NoAccount',
								address: undefined,
								messages: [],
								users: [],
								hasOlder: false,
								historyLoaded: false
							}
				);
			}

			function onClose() {
				detach();
				if (!ctx.active) return;
				ctx.set({ step: 'Connecting', address, error: { message: 'disconnected' } });
				const delay = Math.min(baseDelay * 2 ** failures, MAX_RECONNECT_DELAY_MS);
				failures++;
				reconnectTimer = setTimeout(connect, delay);
			}

			function onMessage(event: { data: string }) {
				heartbeat?.received();
				if (event.data === HEARTBEAT_PONG) return;
				let frame: RoomServerFrame;
				try {
					frame = JSON.parse(event.data);
				} catch {
					return;
				}
				const room = connected();
				if (!room) return;
				switch (frame.type) {
					case 'challenge': {
						session = { challenge: frame.challenge, id: frame.id };
						if (room.loginStatus === 'LoggedOut') {
							ctx.set({ ...room, session, loggingIn: false });
							if (params.autoLogin) login().catch(() => {});
						}
						return;
					}
					case 'history': {
						if (frame.before === undefined) {
							// the newest page (on opening, or on an admission): it overtakes a page asked before it
							newestPage++;
							oldestAsked = undefined;
							if (historyLoaded) {
								historyLoaded = false;
								ctx.set({ ...room, historyLoaded });
							}
							receive(frame.messages, {
								newest: { page: newestPage, hasMore: frame.hasMore }
							}).catch(() => {});
						} else if (frame.before === oldestAsked) {
							// the page `loadOlder` asked for
							oldestAsked = undefined;
							receive(frame.messages, {
								older: { page: newestPage, hasMore: frame.hasMore }
							}).catch(() => {});
						}
						// any other: a page asked before a newest page that overtook it, which it may not join
						return;
					}
					case 'message': {
						receive([frame.message]).catch(() => {});
						return;
					}
					case 'joined': {
						const users = [
							...withoutSession(room.users, frame.id),
							{ address: frame.address, handle: frame.handle, id: frame.id }
						];
						if (
							room.loginStatus === 'LoggedOut' &&
							session &&
							frame.id === session.id &&
							frame.address === address?.toLowerCase()
						) {
							ctx.set({
								...room,
								loginStatus: 'LoggedIn',
								address,
								session,
								users,
								error: undefined
							});
						} else {
							ctx.set({ ...room, users });
						}
						return;
					}
					case 'quit': {
						const users = withoutSession(room.users, frame.id);
						if (room.loginStatus === 'LoggedIn' && frame.id === room.session.id) {
							// a logout, or a demotion by the room's contract (its error came first). A gated room
							// stops sending to it until the next admission, whose newest page is awaited afresh
							// (a page or a loadOlder answer still on its way is dropped)
							if (gated) {
								historyLoaded = false;
								newestPage++;
								oldestAsked = undefined;
							}
							ctx.set({
								...room,
								loginStatus: 'LoggedOut',
								session: room.session,
								users,
								loggingIn: false,
								...(gated ? { historyLoaded: false, loadingOlder: false } : {})
							});
						} else {
							ctx.set({ ...room, users });
						}
						return;
					}
					case 'error': {
						const error: StoreError = { message: frame.error, code: frame.code };
						if (frame.messageID !== undefined) {
							refused(frame.messageID, error, frame.details);
							return;
						}
						if (room.loginStatus === 'LoggedOut' && room.loggingIn) {
							// the login was refused
							ctx.set({ ...room, loggingIn: false, error });
							return;
						}
						ctx.set({ ...room, loadingOlder: false, error });
						return;
					}
				}
			}

			/** the resolver advanced: the messages shown with a `pending` sender handle are checked again */
			async function recheckHandles() {
				const run = generation;
				const waiting = [...shown.values()].filter((m) => m.senderHandleStatus === 'pending');
				if (waiting.length === 0) return;
				const results = await Promise.allSettled(
					waiting.map((m) =>
						checkSenderHandle(
							{
								domain,
								namespace: roomName,
								sender: m.from as `0x${string}`,
								senderHandle: m.handle,
								serverTimestamp: m.timestamp ?? 0
							},
							params.handles
						)
					)
				);
				if (run !== generation || !ctx.active) return;
				results.forEach((result, i) => {
					const seq = waiting[i].seq;
					const known = seq !== undefined ? shown.get(seq) : undefined;
					if (result.status === 'fulfilled' && known && seq !== undefined) {
						shown.set(seq, { ...known, senderHandleStatus: result.value });
					}
				});
				publish();
			}

			/** our message `messageID` refused: composed again once under the server's time when `stale`, else failed */
			function refused(messageID: string, error: StoreError, details: unknown) {
				const serverTime = (details as { serverTime?: number } | undefined)?.serverTime;
				const composed = outgoing.get(messageID);
				outgoing.delete(messageID);
				if (error.code === 'stale' && serverTime && composed) {
					resend(composed, ulidAt(serverTime), messageID).catch(() => {});
					return;
				}
				pending = pending.map((p) =>
					p.messageID === messageID ? { ...p, pending: false, failed: error } : p
				);
				publish({ error });
			}

			function detach() {
				heartbeat?.stop();
				heartbeat = undefined;
				if (!websocket) return;
				websocket.removeEventListener('open', onOpen);
				websocket.removeEventListener('close', onClose);
				websocket.removeEventListener('message', onMessage);
				websocket = undefined;
				session = undefined;
			}

			function connect() {
				reconnectTimer = undefined;
				if (!ctx.active) return;
				ctx.set({ step: 'Connecting', address, error: ctx.get().error });
				const ws = createWebSocket(params.url);
				websocket = ws;
				ws.addEventListener('open', onOpen);
				ws.addEventListener('close', onClose);
				ws.addEventListener('message', onMessage);
			}

			function sendFrame(frame: RoomClientFrame) {
				websocket?.send(JSON.stringify(frame));
			}

			async function login() {
				const room = ctx.get();
				if (
					!account ||
					!websocket ||
					room.step !== 'Connected' ||
					room.loginStatus !== 'LoggedOut'
				) {
					throw new Error(`not logged out`);
				}
				if (!session) {
					throw new Error(`no challenge to sign yet`);
				}
				const ws = websocket;
				const challenge = session;
				ctx.set({ ...room, loggingIn: true, session: challenge });
				// the login is an Ed25519 request signature (the key set's signing key) over this
				// socket's challenge: this server, this room, now
				const signature = await signRequest(
					{
						serverOrigin: serverOriginOf(params.url),
						method: 'GET',
						path: new URL(params.url).pathname,
						body: challenge.challenge
					},
					toPrivateKey(account.keySet.signing.privateKey)
				);
				if (ws !== websocket || !ctx.active) return;
				sendFrame({ type: 'login', address: account.address as `0x${string}`, handle, signature });
			}

			function logout() {
				const room = ctx.get();
				if (!websocket || room.step !== 'Connected' || room.loginStatus !== 'LoggedIn') {
					throw new Error(`not logged in`);
				}
				ctx.set({ ...room, loggingOut: true });
				sendFrame({ type: 'logout' });
			}

			/** compose (sign) and send `content` under `messageID`; `replacing` the pending message it composes again */
			async function resend(composed: RoomMessageToSend, messageID: string, replacing?: string) {
				if (!account) return;
				const run = generation;
				const { signature: _, ...unsigned } = composed;
				const message = { ...unsigned, messageID };
				const signed = {
					...message,
					signature: await signRoomMessage(message, account.keySet.signing.privateKey)
				};
				if (!ctx.active) return;
				if (run !== generation) {
					// the socket was lost while signing: never sent on the next one (it is failed already)
					return;
				}
				if (replacing) {
					pending = pending.map((p) => (p.messageID === replacing ? { ...p, messageID } : p));
				}
				outgoing.set(messageID, signed);
				publish();
				sendFrame({ type: 'message', message: signed });
			}

			async function send(content: string) {
				const room = ctx.get();
				if (
					!account ||
					!websocket ||
					room.step !== 'Connected' ||
					room.loginStatus !== 'LoggedIn'
				) {
					throw new Error(`not logged in`);
				}
				const messageID = newULID();
				pending = [
					...pending,
					{ messageID, from: account.address, handle, content, pending: true }
				];
				publish({ error: undefined });
				const composed: RoomMessageToSend = {
					domain,
					room: roomName,
					messageID,
					sender: account.address.toLowerCase() as `0x${string}`,
					senderHandle: handle,
					senderKeyRef: await keyRefOf(publicKeySetOf(account.keySet)),
					content,
					signature: '0x'
				};
				await resend(composed, messageID);
			}

			function loadOlder() {
				const room = connected();
				// it pages back from the newest page, once shown
				if (!room || !historyLoaded || !hasOlder || room.loadingOlder) return;
				const oldest = Math.min(...[...shown.keys()]);
				if (!Number.isFinite(oldest)) return;
				oldestAsked = oldest;
				ctx.set({ ...room, loadingOlder: true });
				sendFrame({ type: 'history', before: oldest });
			}

			const run = { login, logout, send, loadOlder, forceClose: () => websocket?.close() };
			current = run;
			const stopAdvance = params.handles?.onAdvance?.(() => void recheckHandles().catch(() => {}));
			connect();
			return () => {
				stopAdvance?.();
				if (reconnectTimer) clearTimeout(reconnectTimer);
				const ws = websocket;
				detach();
				ws?.close();
				if (current === run) current = undefined;
			};
		}
	});

	function requireRun() {
		if (!current) {
			throw new Error(`the room has no subscriber`);
		}
		return current;
	}

	return {
		subscribe: store.subscribe,
		/** send a message, signed; it is `pending` until the room relays it, `failed` with the room's error otherwise */
		async sendMessage(content: string) {
			await requireRun().send(content);
		},
		/** ask for the page of history before the oldest message shown (no-op before `historyLoaded`, without `hasOlder`, or while one is asked) */
		loadOlder: () => requireRun().loadOlder(),
		login: () => requireRun().login(),
		logout: () => requireRun().logout(),
		/** close the socket as a network failure would (the room reconnects) */
		debug_forceClose: () => current?.forceClose()
	};
}

export type RoomStore = ReturnType<typeof openRoom>;
