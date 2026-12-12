// The Inbox Durable Object (ADR-0005's Inbox on Cloudflare, to ADR-0006): one
// per (domain, user), SQLite storage. It holds the user's conversation rows in
// the domain (every namespace), their block list, and their live sockets
// (hibernatable: the session's claims are the socket's attachment, so a socket
// outlives the object's eviction), and it pushes its own frames whenever a row
// changes, so the Worker publishes nothing (`LiveInboxRouter`).
//
// Decisions recorded here (the shape is ADR-0005's and ADR-0006's; these are not):
// - The block list is this object's, and it propagates every change to each
//   Conversation object that holds a copy of it (`shared`: every conversation
//   that read it before its first append or delivered an update here, so one
//   whose messages were all hidden from this user is reached too), awaited
//   before `reject` / `unblock` answers, and retried by alarm until each
//   acknowledges. Each change has a version (one more than the last), so a
//   propagation that arrives late or twice changes nothing.
// - The user's own message to a member it blocks lifts the block (ADR-0006
//   "Sending"): when this object applies the user's own update, from a message
//   stored after the block was set, it unblocks as `unblock` does (versioned,
//   propagated and awaited), so an own update retried by alarm after a newer
//   block lifts nothing.
// - An update from a member this user blocks is refused (`{blocked: true}`),
//   whatever the Conversation object believed: the refusal makes it hide the
//   message from this user. Node/Bun's `Inbox.update` has no such check, as the
//   send's own transaction reads the block there.
// - A socket's session expiry is this object's alarm (the soonest of its
//   sockets' `exp` and of its pending propagations), since a timer does not
//   survive hibernation; at the alarm an expired socket is closed with
//   `session-expired` (4001), as on Node/Bun.
// - The heartbeat's `ping` (`@missiv/common`'s heartbeat.ts) is answered `pong`
//   by the runtime (`setWebSocketAutoResponse`), so it neither wakes this
//   object nor bills its duration. An idle socket is not closed here, as it is
//   on Node/Bun: a hibernated socket costs nothing.
// - A socket counts for `isOnline` (the push skip, `PUSH_SKIP_WHEN_ONLINE`)
//   only while it is live: its session not expired AND a ping auto-answered
//   (`getWebSocketAutoResponseTimestamp`, read without waking anything) or its
//   acceptance within `LIVENESS_MS` (90 s, the idle time after which Node/Bun
//   close a socket). A client that vanished without a close frame (a phone off
//   the network) keeps its hibernated socket listed until the runtime notices,
//   possibly until its token's expiry (up to an hour), during which it would
//   otherwise suppress every push (observation
//   `2026-11-28-cf-isonline-stale-up-to-token-expiry`). The acceptance time is
//   in the socket's attachment beside the claims; a socket accepted before it
//   was (no `acceptedAt`) counts from its first auto-answered ping.
// - A frame of a type this object does not know is ignored and the socket
//   stays open; every socket is sent `welcome` first (`@missiv/common`'s
//   inbox.ts, "Room to grow the socket's wire").
// - Read receipts (ADR-0006 "Amendment: read receipts"): the user's settings
//   are this object's (`meta`, key `settings`). After a `markRead`, when the
//   user shares read receipts, the read point goes to the other member's
//   Inbox object (`receiveReceipt`) from the `receipts` table, the highest one
//   to send and the highest acknowledged, retried by alarm until acknowledged
//   (a newer read point replaces a pending one; it is monotonic). The other
//   object applies it to its row's `otherReadSeq` only when its own user shares
//   too (else it acknowledges and changes nothing), so a receipt moves only
//   while both share, as on SQL. A user who stops sharing drops its pending
//   receipts, and sees 0 as every row's `otherReadSeq` (`format`).
// - A receipt is kept as it came, and shown at most the row's `lastSeq`
//   (`format`): the members' rows are updated independently, so the reader's
//   point may be ahead of this row's `lastSeq` (this user's own update still
//   retried), and it shows in full once the row catches up. A receipt for a
//   row that does not exist yet waits in `early_receipts` and is folded in when
//   the row is made. The row's version moves only when what it shows changes,
//   so a receipt about messages hidden from this user moves nothing. A receipt
//   that reaches a user who shares none is dropped (acknowledged): the next
//   newer read point is sent again, where SQL would also resend the same one.
// - The inbox version (`@missiv/common`'s inbox.ts) is this object's rows' own:
//   each change of a row gives it the highest row's version plus one, in the
//   statement that changes it, so `changes` (the polling transport) reads only
//   this object's storage and an unchanged poll is one indexed read. Polling
//   still costs a Worker and a Durable Object request each time, which a
//   hibernated socket does not: the socket stays the cheaper transport here.
// - Members are (account, handle) pairs (ADR-0008): this user's rows are keyed
//   by (handle, namespace, conversationID), two in a conversation between two
//   of its own handles, and so are its read receipts. Its blocks name a member
//   (`blocked`, `blockedHandle`) or, with `blockedHandle` '*', a whole account,
//   and a Conversation object's copy is the effective state for its other
//   member (an account block or that member's). Every change of the block list
//   takes the next `blockVersion` of this object (its one writer, so the
//   versions order every change), and is propagated to each shared
//   conversation with an account it names. A read receipt between two of its
//   own handles is applied here, never sent to itself.
import {DurableObject} from 'cloudflare:workers';
import {
	HEARTBEAT_PING,
	HEARTBEAT_PONG,
	INBOX_CLOSE_SESSION_EXPIRED,
	INBOX_SESSION_EXPIRED_REASON,
	HEARTBEAT_IDLE_INTERVALS,
	HEARTBEAT_INTERVAL_MS,
	INBOX_WS_PROTOCOL,
	membersOfConversationID,
	readInboxClientFrame,
	sameMember,
	type Address,
	type Conversation,
	type ConversationStatus,
	type InboxServerFrame,
	type InboxSettings,
	type Member,
	type Message,
} from '@missiv/common';
import {
	ACCOUNT_BLOCK,
	answerSync,
	formatConversationCursor,
	inboxChangesOf,
	inboxWelcomeFrame,
	type BlockTarget,
	type ConversationKey,
	type InboxChanges,
	type InboxUpdate,
	type SessionClaims,
} from '@missiv/server';
import type {CloudflareWorkerEnv} from '../env.js';
import type {InboxApplyAnswer} from './conversation.js';
import {conversationObject, conversationKeyOf, inboxObject, retryDelayMs, type InboxOwner} from './names.js';

/** How recently a socket must have answered a ping (or been accepted) to count as online: Node/Bun's idle close, 90 s. */
export const LIVENESS_MS = HEARTBEAT_INTERVAL_MS * HEARTBEAT_IDLE_INTERVALS;

/** What a socket carries through hibernation: its session's claims, and when it was accepted (absent on a socket accepted before it was recorded). */
type SocketAttachment = SessionClaims & {acceptedAt?: number};

/**
 * Whether a socket is live at `now`: its session not expired, and its last
 * auto-answered ping (or, before any, its acceptance) within `livenessMs`.
 */
export function isLiveSocket(
	socket: {exp: number; acceptedAt?: number; lastPingAt?: number},
	now: number,
	livenessMs: number = LIVENESS_MS,
): boolean {
	if (socket.exp <= now) {
		return false;
	}
	const lastSign = Math.max(socket.acceptedAt ?? 0, socket.lastPingAt ?? 0);
	return now - lastSign < livenessMs;
}

/** The header with which the Worker hands an upgrade's checked session claims to the Inbox object. */
export const SESSION_CLAIMS_HEADER = 'X-Missiv-Session-Claims';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
	handle TEXT NOT NULL,
	namespace TEXT NOT NULL,
	conversationID TEXT NOT NULL,
	status INTEGER NOT NULL,
	lastSeq INTEGER NOT NULL,
	lastReadSeq INTEGER NOT NULL,
	lastMessageAt INTEGER NOT NULL,
	version INTEGER NOT NULL,
	otherReadSeq INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (handle, namespace, conversationID)
);
CREATE TABLE IF NOT EXISTS early_receipts (
	handle TEXT NOT NULL,
	namespace TEXT NOT NULL,
	conversationID TEXT NOT NULL,
	seq INTEGER NOT NULL,
	PRIMARY KEY (handle, namespace, conversationID)
);
CREATE TABLE IF NOT EXISTS receipts (
	handle TEXT NOT NULL,
	namespace TEXT NOT NULL,
	conversationID TEXT NOT NULL,
	seq INTEGER NOT NULL,
	sentSeq INTEGER NOT NULL,
	attempts INTEGER NOT NULL,
	nextAttemptAt INTEGER NOT NULL,
	PRIMARY KEY (handle, namespace, conversationID)
);
CREATE INDEX IF NOT EXISTS inbox_all ON inbox (namespace, lastMessageAt DESC, conversationID DESC, handle DESC);
CREATE INDEX IF NOT EXISTS inbox_by_status ON inbox (namespace, status, lastMessageAt DESC, conversationID DESC, handle DESC);
CREATE INDEX IF NOT EXISTS inbox_handle_all ON inbox (namespace, handle, lastMessageAt DESC, conversationID DESC);
CREATE INDEX IF NOT EXISTS inbox_handle_by_status ON inbox (namespace, handle, status, lastMessageAt DESC, conversationID DESC);
CREATE INDEX IF NOT EXISTS inbox_version ON inbox (version);
CREATE TABLE IF NOT EXISTS blocks (
	blocked TEXT NOT NULL,
	blockedHandle TEXT NOT NULL,
	timestamp INTEGER NOT NULL,
	PRIMARY KEY (blocked, blockedHandle)
);
CREATE TABLE IF NOT EXISTS shared (
	namespace TEXT NOT NULL,
	conversationID TEXT NOT NULL,
	otherAccount TEXT NOT NULL,
	otherHandle TEXT NOT NULL,
	PRIMARY KEY (namespace, conversationID)
);
CREATE INDEX IF NOT EXISTS shared_by_account ON shared (otherAccount);
CREATE TABLE IF NOT EXISTS propagations (
	namespace TEXT NOT NULL,
	conversationID TEXT NOT NULL,
	blocking INTEGER NOT NULL,
	version INTEGER NOT NULL,
	attempts INTEGER NOT NULL,
	nextAttemptAt INTEGER NOT NULL,
	PRIMARY KEY (namespace, conversationID)
);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);`;

/** The next inbox version: one more than the highest row's (`inbox_version`), in the statement that changes the row. */
const NEXT_VERSION = `(SELECT COALESCE(MAX(version), 0) + 1 FROM inbox)`;

/** Inbox.status as stored (as the SQL store's). */
enum InboxStatus {
	Unaccepted = 0,
	Rejected = 1,
	Accepted = 2,
}
const STATUS_OF: Record<InboxStatus, ConversationStatus> = {
	[InboxStatus.Unaccepted]: 'unaccepted',
	[InboxStatus.Rejected]: 'rejected',
	[InboxStatus.Accepted]: 'accepted',
};
const STATUS_VALUE: Record<ConversationStatus, InboxStatus> = {
	unaccepted: InboxStatus.Unaccepted,
	rejected: InboxStatus.Rejected,
	accepted: InboxStatus.Accepted,
};

type InboxRow = {
	handle: string;
	namespace: string;
	conversationID: string;
	status: InboxStatus;
	lastSeq: number;
	lastReadSeq: number;
	lastMessageAt: number;
	version: number;
	otherReadSeq: number;
};

/** A read receipt of this user's row of `handle` to send to the other member's Inbox object: pending while `seq > sentSeq`. */
type ReceiptRow = {
	handle: string;
	namespace: string;
	conversationID: string;
	seq: number;
	sentSeq: number;
	attempts: number;
	nextAttemptAt: number;
};

/** The settings of a user who set none (as `DEFAULT_INBOX_SETTINGS` on SQL). */
const DEFAULT_SETTINGS: InboxSettings = {readReceipts: true};

/** The effective block state of a shared conversation's other member, to propagate to its Conversation object. */
type PropagationRow = {
	namespace: string;
	conversationID: string;
	blocking: number;
	version: number;
	attempts: number;
	nextAttemptAt: number;
};

/** The upsert of a row, applied only above its `lastSeq` (idempotent and monotonic, ADR-0006), as `SQLInbox`'s. */
const UPSERT = `INSERT INTO inbox (handle, namespace, conversationID, status, lastSeq, lastReadSeq, lastMessageAt, version)
	VALUES (?, ?, ?, ?, ?, ?, ?, ${NEXT_VERSION})
	ON CONFLICT (handle, namespace, conversationID) DO UPDATE SET
	status = CASE WHEN excluded.status = ${InboxStatus.Accepted}
		AND (excluded.lastReadSeq > 0 OR inbox.status = ${InboxStatus.Unaccepted})
		THEN ${InboxStatus.Accepted} ELSE inbox.status END,
	lastSeq = excluded.lastSeq,
	lastReadSeq = MAX(inbox.lastReadSeq, excluded.lastReadSeq),
	lastMessageAt = excluded.lastMessageAt,
	version = excluded.version
	WHERE excluded.lastSeq > inbox.lastSeq`;

export class ServerObjectInbox extends DurableObject<CloudflareWorkerEnv> {
	private sql: SqlStorage;
	private owner?: InboxOwner;
	/** each socket's syncs, answered in turn (in memory: an object with a sync in progress is not evicted) */
	private syncs = new Map<WebSocket, Promise<void>>();
	/** the user's settings, once read (`settings`) */
	private cachedSettings?: InboxSettings;
	/** how recently a socket must have shown a sign of life to count as online (a seam for tests) */
	protected livenessMs = LIVENESS_MS;

	constructor(ctx: DurableObjectState, env: CloudflareWorkerEnv) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(SCHEMA);
		// the heartbeat, answered without waking this object
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
	}

	/** The Conversation object of `key` (a seam for tests). */
	protected conversationOf(key: ConversationKey) {
		return conversationObject(this.env, key);
	}

	/** The Inbox object of another user of the domain (a seam for tests). */
	protected inboxOf(domain: string, user: Address) {
		return inboxObject(this.env, domain, user);
	}

	// ------------------------------------------------------------------------------------------------
	// from the Conversation objects
	// ------------------------------------------------------------------------------------------------

	/**
	 * An inbox update from a Conversation object, with its message: applied to
	 * the row of the update's handle when its seq is above the row's `lastSeq`,
	 * then the message and the row pushed to the user's sockets; refused when
	 * the update is another member's and this user blocks them (their account,
	 * or them as that member). The user's own update, of a message stored after
	 * this user blocked the other member as that member, lifts that block (never
	 * an account block, ADR-0008).
	 */
	async apply(owner: InboxOwner, update: InboxUpdate, message?: Message): Promise<InboxApplyAnswer> {
		this.remember(owner);
		const key = conversationKeyOf(update);
		const other = this.otherMember(key.conversationID, update.handle);
		const foreign = other && other.account !== this.owner!.user ? other : undefined;
		if (foreign) {
			this.share(key, foreign);
		}
		if (!update.own && foreign && this.blocking(foreign)) {
			return {blocked: true, version: this.blockVersion()};
		}
		this.upsert(update);
		const frames: InboxServerFrame[] = message ? [{type: 'message', message}] : [];
		const row = this.row(update.handle, key);
		if (row) {
			frames.push({type: 'conversation', conversation: row});
		}
		this.publish(frames);
		const block = foreign ? this.blockOf(foreign.account, foreign.handle) : undefined;
		if (update.own && foreign && block && update.lastMessageAt >= block.timestamp) {
			await this.changeBlocks(
				owner,
				foreign.account,
				() => this.deleteBlock(foreign.account, foreign.handle),
				foreign.handle,
			);
		}
		return {blocked: false};
	}

	/** This user's block state of the member `other`, for a Conversation object before its first append (which then shares it). */
	async blockState(
		owner: InboxOwner,
		key: ConversationKey,
		other: Member,
	): Promise<{blocking: boolean; version: number}> {
		this.remember(owner);
		this.share(conversationKeyOf(key), other);
		return {blocking: this.blocking(other), version: this.blockVersion()};
	}

	// ------------------------------------------------------------------------------------------------
	// the Inbox port, from the Worker
	// ------------------------------------------------------------------------------------------------

	async update(owner: InboxOwner, update: InboxUpdate): Promise<void> {
		await this.apply(owner, update);
	}

	/**
	 * The rows changed after the version `since` (`Inbox.changes`), from this
	 * object's own storage alone: an unchanged poll is one indexed read here,
	 * and wakes no other object.
	 */
	async changes(owner: InboxOwner, page: {since: number; limit: number}): Promise<InboxChanges> {
		this.remember(owner);
		const version = Number(
			this.sql.exec<{version: number}>(`SELECT COALESCE(MAX(version), 0) AS version FROM inbox`).one().version,
		);
		if (page.since === version) {
			return {version, unchanged: true};
		}
		// above this inbox's version (its storage was reset): every row
		const since = page.since > version ? 0 : page.since;
		const rows = this.sql
			.exec<InboxRow>(`SELECT * FROM inbox WHERE version > ? ORDER BY version ASC LIMIT ?`, since, page.limit + 1)
			.toArray();
		return inboxChangesOf(
			rows.map((row) => this.format(row)),
			version,
			page.limit,
		);
	}

	/** The user's rows of a conversation: one per handle it is a member as. */
	async getConversations(owner: InboxOwner, key: ConversationKey): Promise<Conversation[]> {
		this.remember(owner);
		return this.rows(key);
	}

	async listConversations(
		owner: InboxOwner,
		scope: {domain: string; namespace: string},
		/** `before`: the position after which the page starts, the Worker's parse of the cursor (`parseConversationCursor`) */
		page: {status?: ConversationStatus; handle?: string; before?: [number, string, string]; limit: number},
	): Promise<{conversations: Conversation[]; cursor?: string}> {
		this.remember(owner);
		const [time, conversationID, handle] = page.before ?? [Number.MAX_SAFE_INTEGER, '', ''];
		const status = page.status === undefined ? '' : `AND status = ${STATUS_VALUE[page.status]}`;
		// each list walks its index in order (inbox_all, inbox_by_status, inbox_handle_all, inbox_handle_by_status)
		const rows =
			page.handle === undefined
				? this.sql
						.exec<InboxRow>(
							`SELECT * FROM inbox WHERE namespace = ? ${status} AND (lastMessageAt, conversationID, handle) < (?, ?, ?)
							ORDER BY lastMessageAt DESC, conversationID DESC, handle DESC LIMIT ?`,
							scope.namespace,
							time,
							conversationID,
							handle,
							page.limit + 1,
						)
						.toArray()
				: this.sql
						.exec<InboxRow>(
							`SELECT * FROM inbox WHERE namespace = ? AND handle = ? ${status} AND (lastMessageAt, conversationID) < (?, ?)
							ORDER BY lastMessageAt DESC, conversationID DESC LIMIT ?`,
							scope.namespace,
							page.handle,
							time,
							conversationID,
							page.limit + 1,
						)
						.toArray();
		const kept = rows.slice(0, page.limit);
		const conversations = kept.map((row) => this.format(row));
		if (rows.length > page.limit) {
			const last = kept[kept.length - 1];
			return {
				conversations,
				cursor: formatConversationCursor({
					lastMessageAt: Number(last.lastMessageAt),
					conversationID: last.conversationID,
					handle: last.handle,
				}),
			};
		}
		return {conversations};
	}

	/** Accept the row of this user's `handle`. */
	async accept(owner: InboxOwner, key: ConversationKey, handle: string): Promise<void> {
		this.remember(owner);
		this.sql.exec(
			`UPDATE inbox SET status = ${InboxStatus.Accepted}, version = ${NEXT_VERSION}
			WHERE handle = ? AND namespace = ? AND conversationID = ? AND status <> ${InboxStatus.Accepted}`,
			handle,
			key.namespace,
			key.conversationID,
		);
		this.publishRow(handle, key);
	}

	/**
	 * Reject the row of this user's `handle` and block the member `other` in
	 * the domain: the block reaches every conversation shared with them before
	 * this answers. Between two of this user's own handles, the row only.
	 */
	async reject(owner: InboxOwner, key: ConversationKey, handle: string, other: Member, now: number): Promise<void> {
		this.remember(owner);
		this.sql.exec(
			`UPDATE inbox SET status = ${InboxStatus.Rejected}, version = ${NEXT_VERSION}
			WHERE handle = ? AND namespace = ? AND conversationID = ? AND status <> ${InboxStatus.Rejected}`,
			handle,
			key.namespace,
			key.conversationID,
		);
		if (other.account !== owner.user) {
			this.share(conversationKeyOf(key), other);
			if (!this.blockOf(other.account, other.handle)) {
				await this.changeBlocks(
					owner,
					other.account,
					() => this.insertBlock(other.account, other.handle, now),
					other.handle,
				);
			}
		}
		this.publishRow(handle, key);
	}

	/** Block a member, or (no `handle`) a whole account; never this user's own. Propagated before this answers. */
	async block(owner: InboxOwner, target: BlockTarget, now: number): Promise<void> {
		this.remember(owner);
		if (target.account === owner.user) {
			throw new Error('an account cannot block itself');
		}
		const handle = target.handle ?? ACCOUNT_BLOCK;
		if (!this.blockOf(target.account, handle)) {
			await this.changeBlocks(
				owner,
				target.account,
				() => this.insertBlock(target.account, handle, now),
				target.handle,
			);
		}
	}

	/** Lift the block of a member, or (no `handle`) every block of the account. Propagated before this answers. */
	async unblock(owner: InboxOwner, target: BlockTarget): Promise<void> {
		this.remember(owner);
		const blocked = this.sql
			.exec<{
				n: number;
			}>(
				target.handle === undefined
					? `SELECT count(*) AS n FROM blocks WHERE blocked = ?`
					: `SELECT count(*) AS n FROM blocks WHERE blocked = ? AND blockedHandle = ?`,
				...(target.handle === undefined ? [target.account] : [target.account, target.handle]),
			)
			.one().n;
		if (Number(blocked) > 0) {
			await this.changeBlocks(
				owner,
				target.account,
				() => this.deleteBlock(target.account, target.handle),
				target.handle,
			);
		}
	}

	/**
	 * Mark the row of this user's `handle` read up to `seq`, then send the read
	 * point to the other member's Inbox object when this user shares read
	 * receipts (or apply it here, between two of this user's own handles).
	 */
	async markRead(owner: InboxOwner, key: ConversationKey, handle: string, seq: number): Promise<void> {
		this.remember(owner);
		this.sql.exec(
			`UPDATE inbox SET lastReadSeq = MIN(?, lastSeq), version = ${NEXT_VERSION}
			WHERE handle = ? AND namespace = ? AND conversationID = ? AND MIN(?, lastSeq) > lastReadSeq`,
			seq,
			handle,
			key.namespace,
			key.conversationID,
			seq,
		);
		this.publishRow(handle, key);
		const row = this.row(handle, key);
		if (!row || !this.settings().readReceipts || !this.otherMember(key.conversationID, handle)) {
			return;
		}
		this.sql.exec(
			`INSERT INTO receipts (handle, namespace, conversationID, seq, sentSeq, attempts, nextAttemptAt) VALUES (?, ?, ?, ?, 0, 0, ?)
			ON CONFLICT (handle, namespace, conversationID) DO UPDATE SET seq = MAX(receipts.seq, excluded.seq),
				attempts = 0, nextAttemptAt = excluded.nextAttemptAt`,
			handle,
			key.namespace,
			key.conversationID,
			row.lastReadSeq,
			Date.now() + 1000,
		);
		const receipt = this.receipt(handle, key);
		if (receipt && receipt.seq > receipt.sentSeq) {
			await this.schedule();
			await this.sendReceipt(owner, receipt);
			await this.schedule();
		}
	}

	/**
	 * A read receipt from the other member's Inbox object: their read point, as
	 * the `otherReadSeq` of this user's row of `handle` (raised only; shown at
	 * most its `lastSeq`), when this user shares read receipts too; acknowledged
	 * either way. The version moves, and the row is pushed, only when what the
	 * row shows changes.
	 */
	async receiveReceipt(owner: InboxOwner, key: ConversationKey, handle: string, seq: number): Promise<void> {
		this.remember(owner);
		this.applyReceipt(handle, key, seq);
	}

	async getSettings(owner: InboxOwner): Promise<InboxSettings> {
		this.remember(owner);
		return this.settings();
	}

	/** Change the fields given; a user who stops sharing read receipts drops the ones still pending. */
	async setSettings(owner: InboxOwner, settings: Partial<InboxSettings>): Promise<InboxSettings> {
		this.remember(owner);
		const next: InboxSettings = {
			...this.settings(),
			...Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)),
		};
		this.sql.exec(
			`INSERT INTO meta (key, value) VALUES ('settings', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			JSON.stringify(next),
		);
		this.cachedSettings = next;
		if (!next.readReceipts) {
			this.sql.exec(`UPDATE receipts SET seq = sentSeq, attempts = 0`);
			await this.schedule();
		}
		return next;
	}

	// ------------------------------------------------------------------------------------------------
	// the live side
	// ------------------------------------------------------------------------------------------------

	/** whether the user has a live socket: its session not expired, and a ping answered (or its acceptance) within `livenessMs` */
	async isOnline(owner: InboxOwner): Promise<boolean> {
		this.remember(owner);
		const now = Date.now();
		return this.ctx.getWebSockets().some((ws) => {
			const attachment = claimsOf(ws);
			if (!attachment) {
				return false;
			}
			return isLiveSocket(
				{
					exp: attachment.exp,
					acceptedAt: attachment.acceptedAt,
					lastPingAt: this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime(),
				},
				now,
				this.livenessMs,
			);
		});
	}

	/** An upgrade whose token the Worker checked (its claims in `SESSION_CLAIMS_HEADER`): the socket, hibernatable. */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get('Upgrade') !== 'websocket') {
			return new Response('expected a websocket upgrade', {status: 426});
		}
		const claims = JSON.parse(request.headers.get(SESSION_CLAIMS_HEADER) ?? 'null') as SessionClaims | null;
		if (!claims) {
			return new Response('no session', {status: 401});
		}
		this.remember({domain: claims.domain, user: claims.account});
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		// the session survives the object's hibernation with the socket
		server.serializeAttachment({...claims, acceptedAt: Date.now()} satisfies SocketAttachment);
		server.send(JSON.stringify(inboxWelcomeFrame()));
		await this.schedule();
		return new Response(null, {status: 101, webSocket: client, headers: {'Sec-WebSocket-Protocol': INBOX_WS_PROTOCOL}});
	}

	async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
		const claims = claimsOf(ws);
		if (!claims || claims.exp <= Date.now()) {
			closeQuietly(ws, INBOX_CLOSE_SESSION_EXPIRED, INBOX_SESSION_EXPIRED_REASON);
			return;
		}
		const previous = this.syncs.get(ws) ?? Promise.resolve();
		const next = previous
			.then(() => this.answer(ws, claims, data))
			.catch((err) => console.error(`inbox: a sync failed`, err));
		this.syncs.set(ws, next);
		await next;
		if (this.syncs.get(ws) === next) {
			this.syncs.delete(ws);
		}
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		this.syncs.delete(ws);
		// complete the closing handshake (Cloudflare's "Use WebSockets": reply with close())
		if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
			closeQuietly(ws, code, reason);
		} else {
			closeQuietly(ws);
		}
		await this.schedule();
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		this.syncs.delete(ws);
		await this.schedule();
	}

	/** Close the sockets whose session expired, retry the pending propagations, schedule the next alarm. Never throws. */
	async alarm(): Promise<void> {
		try {
			const now = Date.now();
			for (const ws of this.ctx.getWebSockets()) {
				const claims = claimsOf(ws);
				if (!claims || claims.exp <= now) {
					closeQuietly(ws, INBOX_CLOSE_SESSION_EXPIRED, INBOX_SESSION_EXPIRED_REASON);
				}
			}
			const owner = this.loadOwner();
			if (owner) {
				// every pending one, not only the soonest's (a propagation is idempotent)
				const due = this.sql.exec<PropagationRow>(`SELECT * FROM propagations`).toArray();
				await Promise.all(due.map((row) => this.propagate(owner, row)));
				// every pending read receipt (monotonic, so idempotent too)
				const receipts = this.sql.exec<ReceiptRow>(`SELECT * FROM receipts WHERE seq > sentSeq`).toArray();
				await Promise.all(receipts.map((row) => this.sendReceipt(owner, row)));
			}
		} catch (err) {
			console.error(`inbox: the alarm failed`, err);
		} finally {
			await this.schedule();
		}
	}

	private async answer(ws: WebSocket, claims: SessionClaims, data: string | ArrayBuffer): Promise<void> {
		const frame = readInboxClientFrame(data);
		if (frame.kind === 'unknown') {
			// a frame of a newer client: ignored, the socket stays open
			return;
		}
		if (frame.kind === 'invalid') {
			// 1008: policy violation; not a frame at all, or a malformed sync
			closeQuietly(ws, 1008, 'expected a sync frame');
			return;
		}
		await answerSync(
			{
				conversations: {
					listMessages: (reader, key, page) =>
						this.conversationOf(key).listMessages(conversationKeyOf(key), reader, page) as Promise<{
							messages: Message[];
							hasMore: boolean;
						}>,
				},
				inbox: {
					getConversations: async (_user, key) => this.rows(key),
					update: async (update) => {
						await this.apply({domain: claims.domain, user: claims.account}, update);
					},
				},
			},
			claims,
			frame.sync,
			(frame) => ws.send(JSON.stringify(frame)),
			() => ws.readyState === 1, // OPEN
		);
	}

	// ------------------------------------------------------------------------------------------------
	// blocks and their propagation
	// ------------------------------------------------------------------------------------------------

	/**
	 * Change this user's blocks of `account` (`change`, a write of the block
	 * list), under the next block version, then propagate the effective state
	 * of every conversation shared with that account (each with one of its
	 * handles), or only with the member `account` as `handle` when the change is
	 * that member's block, to its Conversation object, awaited, retried by alarm
	 * until each acknowledges.
	 */
	private async changeBlocks(owner: InboxOwner, account: Address, change: () => void, handle?: string) {
		change();
		const version = this.blockVersion() + 1;
		this.sql.exec(
			`INSERT INTO meta (key, value) VALUES ('blockVersion', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			String(version),
		);
		const shared = this.sql
			.exec<{
				namespace: string;
				conversationID: string;
				otherHandle: string;
			}>(
				handle === undefined
					? `SELECT namespace, conversationID, otherHandle FROM shared WHERE otherAccount = ?`
					: `SELECT namespace, conversationID, otherHandle FROM shared WHERE otherAccount = ? AND otherHandle = ?`,
				...(handle === undefined ? [account] : [account, handle]),
			)
			.toArray();
		const rows: PropagationRow[] = shared.map((conversation) => ({
			namespace: conversation.namespace,
			conversationID: conversation.conversationID,
			blocking: this.blocking({account, handle: conversation.otherHandle}) ? 1 : 0,
			version,
			attempts: 0,
			nextAttemptAt: Date.now() + 1000,
		}));
		for (const row of rows) {
			this.sql.exec(
				`INSERT OR REPLACE INTO propagations (namespace, conversationID, blocking, version, attempts, nextAttemptAt)
				VALUES (?, ?, ?, ?, ?, ?)`,
				row.namespace,
				row.conversationID,
				row.blocking,
				row.version,
				row.attempts,
				row.nextAttemptAt,
			);
		}
		await this.schedule();
		await Promise.all(rows.map((row) => this.propagate(owner, row)));
		await this.schedule();
	}

	private async propagate(owner: InboxOwner, row: PropagationRow): Promise<void> {
		const key = {domain: owner.domain, namespace: row.namespace, conversationID: row.conversationID};
		try {
			await this.conversationOf(key).setBlock(key, owner.user, row.blocking === 1, row.version);
			this.sql.exec(
				`DELETE FROM propagations WHERE namespace = ? AND conversationID = ? AND version = ?`,
				row.namespace,
				row.conversationID,
				row.version,
			);
		} catch (err) {
			console.error(`inbox: a block propagation failed, retried by alarm`, err);
			const attempts = row.attempts + 1;
			this.sql.exec(
				`UPDATE propagations SET attempts = ?, nextAttemptAt = ? WHERE namespace = ? AND conversationID = ? AND version = ?`,
				attempts,
				Date.now() + retryDelayMs(attempts),
				row.namespace,
				row.conversationID,
				row.version,
			);
		}
	}

	/** The alarm at the soonest of the sockets' session expiry and the propagations' next attempt; none when neither. */
	private async schedule(): Promise<void> {
		const now = Date.now();
		let next = this.sql
			.exec<{next: number | null}>(
				`SELECT MIN(next) AS next FROM (SELECT MIN(nextAttemptAt) AS next FROM propagations
				UNION ALL SELECT MIN(nextAttemptAt) AS next FROM receipts WHERE seq > sentSeq)`,
			)
			.one().next;
		for (const ws of this.ctx.getWebSockets()) {
			const exp = claimsOf(ws)?.exp;
			if (exp !== undefined && exp > now && (next === null || exp < next)) {
				next = exp;
			}
		}
		if (next === null) {
			await this.ctx.storage.deleteAlarm();
		} else {
			await this.ctx.storage.setAlarm(next);
		}
	}

	// ------------------------------------------------------------------------------------------------
	// read receipts
	// ------------------------------------------------------------------------------------------------

	/** the user's settings, read once per instance (this object is their only writer) */
	private settings(): InboxSettings {
		if (!this.cachedSettings) {
			const rows = this.sql.exec<{value: string}>(`SELECT value FROM meta WHERE key = 'settings'`).toArray();
			this.cachedSettings = rows[0]
				? {...DEFAULT_SETTINGS, ...(JSON.parse(rows[0].value) as Partial<InboxSettings>)}
				: {...DEFAULT_SETTINGS};
		}
		return this.cachedSettings;
	}

	private receipt(handle: string, key: {namespace: string; conversationID: string}): ReceiptRow | undefined {
		const rows = this.sql
			.exec<ReceiptRow>(
				`SELECT * FROM receipts WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				handle,
				key.namespace,
				key.conversationID,
			)
			.toArray();
		return rows[0];
	}

	/**
	 * Send a pending read receipt to the other member's Inbox object (or apply
	 * it here, between two of this user's own handles); on failure, retried by
	 * alarm.
	 */
	private async sendReceipt(owner: InboxOwner, row: ReceiptRow): Promise<void> {
		const other = this.otherMember(row.conversationID, row.handle);
		if (!other) {
			return;
		}
		const key = {domain: owner.domain, namespace: row.namespace, conversationID: row.conversationID};
		try {
			if (other.account === owner.user) {
				this.applyReceipt(other.handle, key, row.seq);
			} else {
				await this.inboxOf(owner.domain, other.account).receiveReceipt(
					{domain: owner.domain, user: other.account},
					key,
					other.handle,
					row.seq,
				);
			}
			this.sql.exec(
				`UPDATE receipts SET sentSeq = MAX(sentSeq, ?), attempts = 0 WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				row.seq,
				row.handle,
				row.namespace,
				row.conversationID,
			);
		} catch (err) {
			console.error(`inbox: a read receipt failed, retried by alarm`, err);
			const attempts = row.attempts + 1;
			this.sql.exec(
				`UPDATE receipts SET attempts = ?, nextAttemptAt = ? WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				attempts,
				Date.now() + retryDelayMs(attempts),
				row.handle,
				row.namespace,
				row.conversationID,
			);
		}
	}

	/** The other member's read point, to the row of this user's `handle` (see `receiveReceipt`). */
	private applyReceipt(handle: string, key: ConversationKey, seq: number) {
		if (!this.settings().readReceipts) {
			return;
		}
		const before = this.rawRow(handle, key);
		if (!before) {
			// the row is not made yet (this user's update still retried): folded in when it is
			this.sql.exec(
				`INSERT INTO early_receipts (handle, namespace, conversationID, seq) VALUES (?, ?, ?, ?)
				ON CONFLICT (handle, namespace, conversationID) DO UPDATE SET seq = MAX(early_receipts.seq, excluded.seq)`,
				handle,
				key.namespace,
				key.conversationID,
				seq,
			);
			return;
		}
		if (seq <= Number(before.otherReadSeq)) {
			return;
		}
		const shows = Math.min(seq, Number(before.lastSeq)) > Math.min(Number(before.otherReadSeq), Number(before.lastSeq));
		this.sql.exec(
			`UPDATE inbox SET otherReadSeq = ?${shows ? `, version = ${NEXT_VERSION}` : ''}
			WHERE handle = ? AND namespace = ? AND conversationID = ?`,
			seq,
			handle,
			key.namespace,
			key.conversationID,
		);
		if (shows) {
			this.publishRow(handle, key);
		}
	}

	/** The current block version: the last change of the block list's (0 before any). */
	private blockVersion(): number {
		const rows = this.sql.exec<{value: string}>(`SELECT value FROM meta WHERE key = 'blockVersion'`).toArray();
		return rows[0] ? Number(rows[0].value) : 0;
	}

	/** The block of `account` as `handle` (`ACCOUNT_BLOCK`: the whole account), if this user set one. */
	private blockOf(account: Address, handle: string): {timestamp: number} | undefined {
		const rows = this.sql
			.exec<{
				timestamp: number;
			}>(`SELECT timestamp FROM blocks WHERE blocked = ? AND blockedHandle = ?`, account, handle)
			.toArray();
		return rows[0] ? {timestamp: Number(rows[0].timestamp)} : undefined;
	}

	/** Whether this user blocks the member: its whole account, or it as that member. */
	private blocking(member: Member): boolean {
		return (
			this.sql
				.exec(
					`SELECT 1 FROM blocks WHERE blocked = ? AND blockedHandle IN (?, ?)`,
					member.account,
					ACCOUNT_BLOCK,
					member.handle,
				)
				.toArray().length > 0
		);
	}

	private insertBlock(account: Address, handle: string, now: number) {
		this.sql.exec(
			`INSERT OR IGNORE INTO blocks (blocked, blockedHandle, timestamp) VALUES (?, ?, ?)`,
			account,
			handle,
			now,
		);
	}

	/** Delete the block of `account` as `handle`, or (none) every block of the account. */
	private deleteBlock(account: Address, handle?: string) {
		if (handle === undefined) {
			this.sql.exec(`DELETE FROM blocks WHERE blocked = ?`, account);
		} else {
			this.sql.exec(`DELETE FROM blocks WHERE blocked = ? AND blockedHandle = ?`, account, handle);
		}
	}

	/** remember that this conversation's object holds a copy of this inbox's block state of its other member, `other` */
	private share(key: ConversationKey, other: Member) {
		this.sql.exec(
			`INSERT OR IGNORE INTO shared (namespace, conversationID, otherAccount, otherHandle) VALUES (?, ?, ?, ?)`,
			key.namespace,
			key.conversationID,
			other.account,
			other.handle,
		);
	}

	// ------------------------------------------------------------------------------------------------
	// rows and frames
	// ------------------------------------------------------------------------------------------------

	private upsert(update: InboxUpdate) {
		this.sql.exec(
			UPSERT,
			update.handle,
			update.namespace,
			update.conversationID,
			update.own || update.accepted ? InboxStatus.Accepted : InboxStatus.Unaccepted,
			update.seq,
			update.own ? update.seq : 0,
			update.lastMessageAt,
		);
		// a receipt that came before the row was made (its version is the upsert's)
		const early = this.sql
			.exec<{
				seq: number;
			}>(
				`SELECT seq FROM early_receipts WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				update.handle,
				update.namespace,
				update.conversationID,
			)
			.toArray()[0];
		if (early) {
			this.sql.exec(
				`UPDATE inbox SET otherReadSeq = MAX(otherReadSeq, ?) WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				early.seq,
				update.handle,
				update.namespace,
				update.conversationID,
			);
			this.sql.exec(
				`DELETE FROM early_receipts WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				update.handle,
				update.namespace,
				update.conversationID,
			);
		}
	}

	private rawRow(handle: string, key: {namespace: string; conversationID: string}): InboxRow | undefined {
		return this.sql
			.exec<InboxRow>(
				`SELECT * FROM inbox WHERE handle = ? AND namespace = ? AND conversationID = ?`,
				handle,
				key.namespace,
				key.conversationID,
			)
			.toArray()[0];
	}

	private row(handle: string, key: {namespace: string; conversationID: string}): Conversation | undefined {
		const row = this.rawRow(handle, key);
		return row ? this.format(row) : undefined;
	}

	/** every row of the user in a conversation (two between two of its handles), by handle */
	private rows(key: {namespace: string; conversationID: string}): Conversation[] {
		return this.sql
			.exec<InboxRow>(
				`SELECT * FROM inbox WHERE namespace = ? AND conversationID = ? ORDER BY handle`,
				key.namespace,
				key.conversationID,
			)
			.toArray()
			.map((row) => this.format(row));
	}

	private format(row: InboxRow): Conversation {
		return {
			domain: this.owner?.domain ?? this.loadOwner()?.domain ?? '',
			namespace: row.namespace,
			conversationID: row.conversationID,
			handle: row.handle,
			members: membersOfConversationID(row.conversationID) ?? [],
			status: STATUS_OF[Number(row.status) as InboxStatus],
			lastSeq: Number(row.lastSeq),
			lastReadSeq: Number(row.lastReadSeq),
			// who does not share read receipts sees nobody's
			otherReadSeq: this.settings().readReceipts ? Math.min(Number(row.otherReadSeq ?? 0), Number(row.lastSeq)) : 0,
			lastMessageAt: Number(row.lastMessageAt),
			version: Number(row.version),
		};
	}

	private publishRow(handle: string, key: ConversationKey) {
		const row = this.row(handle, key);
		if (row) {
			this.publish([{type: 'conversation', conversation: row}]);
		}
	}

	/** the frames to every open socket of the user (none: nothing happens) */
	private publish(frames: InboxServerFrame[]) {
		const sockets = this.ctx.getWebSockets();
		if (sockets.length === 0 || frames.length === 0) {
			return;
		}
		const data = frames.map((frame) => JSON.stringify(frame));
		for (const ws of sockets) {
			for (const text of data) {
				try {
					ws.send(text);
				} catch (err) {
					// a socket closing as we send: its close removes it
					console.error(`inbox: a send failed`, err);
				}
			}
		}
	}

	/** the other member of a conversation, for this user's member of `handle` (undefined when it is not one) */
	private otherMember(conversationID: string, handle: string): Member | undefined {
		const members = membersOfConversationID(conversationID);
		const me = {account: (this.owner?.user.toLowerCase() ?? '') as Address, handle};
		if (!members || !members.some((member) => sameMember(member, me))) {
			return undefined;
		}
		return members.find((member) => !sameMember(member, me));
	}

	/** the (domain, user) this object is, from the first call that named it (the alarm has no argument) */
	private remember(owner: InboxOwner) {
		if (!this.owner) {
			this.owner = {domain: owner.domain, user: owner.user};
			this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('owner', ?)`, JSON.stringify(this.owner));
		}
	}

	private loadOwner(): InboxOwner | undefined {
		if (!this.owner) {
			const rows = this.sql.exec<{value: string}>(`SELECT value FROM meta WHERE key = 'owner'`).toArray();
			this.owner = rows[0] ? (JSON.parse(rows[0].value) as InboxOwner) : undefined;
		}
		return this.owner;
	}
}

function claimsOf(ws: WebSocket): SocketAttachment | undefined {
	return (ws.deserializeAttachment() as SocketAttachment | null) ?? undefined;
}

function closeQuietly(ws: WebSocket, code?: number, reason?: string) {
	try {
		if (code === undefined) {
			ws.close();
		} else {
			ws.close(code, reason);
		}
	} catch {
		// already closed
	}
}
