// The ConversationStore and the Inbox over `remote-sql` (ADR-0005), for Node.js
// (libSQL) and Bun (bun:sqlite): `Messages`, `Inbox` and `Blocks` of one
// database, so a send is ONE transaction (one `batch`): the dedup read, the
// append under the next seq with the block check, both members' inbox rows,
// the lift of the sender's block of the recipient member (a message the
// blocker sends unblocks, ADR-0006 "Sending"; never an account block,
// ADR-0008), and the read of what was stored (with the recipient's app origin,
// for the push). Six statements, whatever the size of the conversation or of
// the inboxes: each one is a lookup on a primary key or a unique index (the
// next seq is the last one, read backwards on the messages' primary key; the
// block check two keys of `Blocks`, the account's and the member's).
//
// A member is an account and a handle (ADR-0008): inbox rows are keyed by
// (user, handle), blocks name a member or (`blockedHandle` '*') a whole
// account, and the inbox version stays one counter per (user, domain).
import type {RemoteSQL} from 'remote-sql';
import {
	membersOfConversationID,
	sameMember,
	type Address,
	type Conversation,
	type InboxSettings,
	type Member,
	type Message,
	type MessageToSend,
} from '@missiv/common';
import {MissivError} from '../../errors.js';
import type {
	AppendResult,
	BlockTarget,
	ConversationKey,
	ConversationStore,
	Inbox,
	InboxChanges,
	InboxUpdate,
} from '../ports.js';
import type {ConversationStatus} from '@missiv/common';

/** Inbox.status as stored. */
export enum InboxStatus {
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

/** Above every seq and every timestamp: the open end of a page. */
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;

/** `Blocks.blockedHandle` of an account block: every handle of the account (never a handle, which has no `*`). */
export const ACCOUNT_BLOCK = '*';

/**
 * The cursor of a conversation list: `<lastMessageAt>:<conversationID>:<handle>`
 * of the page's last item, its position in the index (a list of every handle
 * may hold two rows of one conversation, one per handle), so the next page
 * starts right after it however many items share its time. Neither a
 * conversationID nor a handle holds `:`.
 */
export function formatConversationCursor(row: {lastMessageAt: number; conversationID: string; handle: string}): string {
	return `${row.lastMessageAt}:${row.conversationID}:${row.handle}`;
}

/** The position a conversation-list cursor names; `invalid_request` for a malformed one. */
export function parseConversationCursor(cursor: string): [number, string, string] {
	const parts = cursor.split(':');
	const time = Number(parts[0]);
	if (parts.length !== 3 || parts[0] === '' || !Number.isInteger(time)) {
		throw new MissivError('invalid_request', 'malformed cursor');
	}
	return [time, parts[1], parts[2]];
}

type MessageRow = {
	domain: string;
	namespace: string;
	conversationID: string;
	seq: number;
	messageID: string;
	sender: Address;
	senderHandle: string;
	senderKeyRef: `0x${string}`;
	scheme: 'clear' | 'pairwise-v1';
	keyID: string | null;
	content: string;
	signature: `0x${string}`;
	serverTimestamp: number;
	hiddenFrom: Address | null;
};

function formatMessage(row: MessageRow): Message {
	return {
		domain: row.domain,
		namespace: row.namespace,
		conversationID: row.conversationID,
		messageID: row.messageID,
		sender: row.sender,
		senderHandle: row.senderHandle,
		senderKeyRef: row.senderKeyRef,
		scheme: row.scheme,
		keyID: row.keyID,
		content: row.content,
		signature: row.signature,
		seq: Number(row.seq),
		serverTimestamp: Number(row.serverTimestamp),
	} as Message;
}

/**
 * The upsert rule of an inbox row, shared by `Inbox.update` and the send's own
 * statements, so both apply an update the same way: only when its seq is above
 * the row's `lastSeq` (idempotent and monotonic, ADR-0006). An update can only
 * promote the status to accepted (the sender's own message) and only raise
 * `lastReadSeq`; the recipient's update carries `unaccepted` and 0, so it moves
 * neither. A message between two handles of one account carries `accepted`
 * and 0 for the recipient's row: never a request, but it promotes only an
 * unaccepted row, so a rejection of one's own other handle stays (the
 * sender's own update, read up to its seq, promotes any status).
 */
const INBOX_UPSERT = `ON CONFLICT (user, handle, domain, namespace, conversationID) DO UPDATE SET
	status = CASE WHEN excluded.status = ${InboxStatus.Accepted}
		AND (excluded.lastReadSeq > 0 OR Inbox.status = ${InboxStatus.Unaccepted})
		THEN ${InboxStatus.Accepted} ELSE Inbox.status END,
	lastSeq = excluded.lastSeq,
	lastReadSeq = MAX(Inbox.lastReadSeq, excluded.lastReadSeq),
	lastMessageAt = excluded.lastMessageAt,
	version = excluded.version
	WHERE excluded.lastSeq > Inbox.lastSeq`;

const INBOX_COLUMNS = `(user, handle, domain, namespace, conversationID, status, lastSeq, lastReadSeq, lastMessageAt, version)`;

/**
 * The next inbox version of (`user`, `domain`), the SQL parameters naming them:
 * one more than the user's highest row's (read backwards on idx_inbox_version),
 * computed in the statement that changes the row, so the change and its
 * version are one write (SQLite runs one writer at a time).
 */
function nextVersion(user: string, domain: string): string {
	return `(SELECT COALESCE(MAX(version), 0) + 1 FROM Inbox WHERE user = ${user} AND domain = ${domain})`;
}

export class SQLConversationStore implements ConversationStore {
	constructor(private db: RemoteSQL) {}

	async append(
		message: MessageToSend,
		members: {sender: Member; recipient: Member},
		now: number,
	): Promise<AppendResult> {
		const {domain, namespace, conversationID, messageID} = message;
		const {sender, recipient} = members;
		const key = [domain, namespace, conversationID] as const;
		// between two handles of one account: never a request, never hidden, never pushed
		const ownAccount = sender.account === recipient.account;
		const [before, , , , , after] = await this.db.batch([
			// 1. a message already stored under this messageID (a retry, or a conflict)
			this.db
				.prepare(
					`SELECT seq, signature FROM Messages WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND messageID = ?4`,
				)
				.bind(...key, messageID),
			// 2. the append: the next seq; hidden from the recipient when its account
			// blocked the sender's account, or the sender as this member, in the
			// domain; nothing when the messageID is stored
			this.db
				.prepare(
					`INSERT INTO Messages (domain, namespace, conversationID, seq, messageID, sender, senderHandle, senderKeyRef,
						scheme, keyID, content, signature, serverTimestamp, hiddenFrom)
					SELECT ?1, ?2, ?3,
						COALESCE((SELECT seq FROM Messages WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3
							ORDER BY seq DESC LIMIT 1), 0) + 1,
						?4, ?5, ?13, ?6, ?7, ?8, ?9, ?10, ?11,
						CASE WHEN EXISTS (SELECT 1 FROM Blocks WHERE domain = ?1 AND user = ?12 AND blocked = ?5
							AND blockedHandle IN ('${ACCOUNT_BLOCK}', ?13)) THEN ?12 ELSE NULL END
					WHERE true
					ON CONFLICT (domain, namespace, conversationID, messageID) DO NOTHING`,
				)
				.bind(
					...key,
					messageID,
					sender.account,
					message.senderKeyRef,
					message.scheme,
					message.keyID,
					message.content,
					message.signature,
					now,
					recipient.account,
					sender.handle,
				),
			// 3. the sender's inbox row: accepted, read up to its own message
			this.db
				.prepare(
					`INSERT INTO Inbox ${INBOX_COLUMNS}
					SELECT ?5, ?7, domain, namespace, conversationID, ${InboxStatus.Accepted}, seq, seq, serverTimestamp,
						${nextVersion('?5', '?1')} FROM Messages
					WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND messageID = ?4 AND signature = ?6
					${INBOX_UPSERT}`,
				)
				.bind(...key, messageID, sender.account, message.signature, sender.handle),
			// 4. the recipient's, unless the message is hidden from them: a request,
			// or accepted (unread) from another handle of the same account
			this.db
				.prepare(
					`INSERT INTO Inbox ${INBOX_COLUMNS}
					SELECT ?5, ?7, domain, namespace, conversationID, ?8, seq, 0, serverTimestamp,
						${nextVersion('?5', '?1')} FROM Messages
					WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND messageID = ?4 AND signature = ?6
						AND hiddenFrom IS NULL
					${INBOX_UPSERT}`,
				)
				.bind(
					...key,
					messageID,
					recipient.account,
					message.signature,
					recipient.handle,
					ownAccount ? InboxStatus.Accepted : InboxStatus.Unaccepted,
				),
			// 5. the sender's block of the recipient member in the domain, lifted by
			// this message when it was set before it (an older message retried after
			// a newer block lifts nothing; nothing on a conflict; an account block is
			// lifted only by unblock, ADR-0008)
			this.db
				.prepare(
					`DELETE FROM Blocks WHERE domain = ?1 AND user = ?5 AND blocked = ?7 AND blockedHandle = ?8
					AND timestamp <= (SELECT serverTimestamp FROM Messages
						WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND messageID = ?4 AND signature = ?6)`,
				)
				.bind(...key, messageID, sender.account, message.signature, recipient.account, recipient.handle),
			// 6. what is stored, with the recipient's app origin (their current key set's) for the push
			this.db
				.prepare(
					`SELECT m.*, k.appOrigin AS recipientAppOrigin FROM Messages m
					LEFT JOIN DomainUsers d ON d.user = ?5 AND d.domain = m.domain
					LEFT JOIN KeySets k ON k.domain = d.domain AND k.keyRef = d.keyRef AND k.user = d.user
					WHERE m.domain = ?1 AND m.namespace = ?2 AND m.conversationID = ?3 AND m.messageID = ?4`,
				)
				.bind(...key, messageID, recipient.account),
		]);
		const stored = after.results[0] as (MessageRow & {recipientAppOrigin: string | null}) | undefined;
		if (!stored) {
			throw new MissivError('internal', 'the message was not stored');
		}
		if (stored.signature !== message.signature) {
			return {status: 'conflict'};
		}
		if (before.results.length > 0) {
			return {status: 'duplicate', message: formatMessage(stored)};
		}
		const hiddenFrom = stored.hiddenFrom ?? undefined;
		return {
			status: 'appended',
			message: formatMessage(stored),
			...(hiddenFrom ? {hiddenFrom} : {}),
			pushTo:
				!hiddenFrom && !ownAccount && stored.recipientAppOrigin
					? [{address: recipient.account, handle: recipient.handle, appOrigin: stored.recipientAppOrigin}]
					: [],
			pendingInboxUpdates: [],
		};
	}

	async listMessages(
		reader: Address,
		key: ConversationKey,
		page: {after?: number; before?: number; limit: number},
	): Promise<{messages: Message[]; hasMore: boolean}> {
		const forward = page.after !== undefined;
		const {results} = await this.db
			.prepare(
				forward
					? `SELECT * FROM Messages WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND seq > ?4
						AND (hiddenFrom IS NULL OR hiddenFrom <> ?5) ORDER BY seq ASC LIMIT ?6`
					: `SELECT * FROM Messages WHERE domain = ?1 AND namespace = ?2 AND conversationID = ?3 AND seq < ?4
						AND (hiddenFrom IS NULL OR hiddenFrom <> ?5) ORDER BY seq DESC LIMIT ?6`,
			)
			.bind(
				key.domain,
				key.namespace,
				key.conversationID,
				forward ? page.after : (page.before ?? MAX_INTEGER),
				reader,
				page.limit + 1,
			)
			.all<MessageRow>();
		const rows = results.slice(0, page.limit).map(formatMessage);
		return {messages: forward ? rows : rows.reverse(), hasMore: results.length > page.limit};
	}
}

type InboxRow = {
	user: Address;
	handle: string;
	domain: string;
	namespace: string;
	conversationID: string;
	status: InboxStatus;
	lastSeq: number;
	lastReadSeq: number;
	lastMessageAt: number;
	version: number;
	otherReadSeq: number;
	/** whether the row's user shares read receipts in the domain (`INBOX_SELECT`): 0 or 1 */
	shares: number;
};

/** The settings of an account that set none. */
export const DEFAULT_INBOX_SETTINGS: InboxSettings = {readReceipts: true};

/**
 * The rows of `Inbox` as a reader gets them: with `shares`, whether their user
 * shares read receipts in the domain (one lookup on InboxSettings' primary
 * key), since a user who does not sees nobody's (`formatConversation`).
 */
const INBOX_SELECT = `SELECT Inbox.*, COALESCE((SELECT readReceipts FROM InboxSettings s
	WHERE s.user = Inbox.user AND s.domain = Inbox.domain), 1) AS shares FROM Inbox`;

function formatConversation(row: InboxRow): Conversation {
	return {
		domain: row.domain,
		namespace: row.namespace,
		conversationID: row.conversationID,
		handle: row.handle,
		members: membersOfConversationID(row.conversationID) ?? [],
		status: STATUS_OF[Number(row.status) as InboxStatus],
		lastSeq: Number(row.lastSeq),
		lastReadSeq: Number(row.lastReadSeq),
		otherReadSeq: Number(row.shares) === 0 ? 0 : Math.min(Number(row.otherReadSeq ?? 0), Number(row.lastSeq)),
		lastMessageAt: Number(row.lastMessageAt),
		version: Number(row.version),
	};
}

/**
 * A page of `Inbox.changes` from the rows read (oldest change first, at most
 * `limit + 1`, the extra one saying there are more) and the inbox's version
 * read before them: the version to poll from next is the last kept row's when
 * there are more, else the inbox's (or a row's above it, written in between).
 */
export function inboxChangesOf(rows: Conversation[], version: number, limit: number): InboxChanges {
	const conversations = rows.slice(0, limit);
	const hasMore = rows.length > limit;
	const last = conversations[conversations.length - 1]?.version ?? 0;
	return {version: hasMore ? last : Math.max(version, last), conversations, hasMore};
}

export class SQLInbox implements Inbox {
	constructor(private db: RemoteSQL) {}

	async update(update: InboxUpdate): Promise<void> {
		await this.db
			.prepare(
				`INSERT INTO Inbox ${INBOX_COLUMNS} VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ${nextVersion('?1', '?3')})
				${INBOX_UPSERT}`,
			)
			.bind(
				update.user,
				update.handle,
				update.domain,
				update.namespace,
				update.conversationID,
				update.own || update.accepted ? InboxStatus.Accepted : InboxStatus.Unaccepted,
				update.seq,
				update.own ? update.seq : 0,
				update.lastMessageAt,
			)
			.all();
	}

	async changes(user: Address, domain: string, page: {since: number; limit: number}): Promise<InboxChanges> {
		const {results: current} = await this.db
			.prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM Inbox WHERE user = ?1 AND domain = ?2`)
			.bind(user, domain)
			.all<{version: number}>();
		const version = Number(current[0]?.version ?? 0);
		if (page.since === version) {
			return {version, unchanged: true};
		}
		// above the inbox's version: the database was reset, so every row
		const since = page.since > version ? 0 : page.since;
		const {results} = await this.db
			.prepare(`${INBOX_SELECT} WHERE user = ?1 AND domain = ?2 AND version > ?3 ORDER BY version ASC LIMIT ?4`)
			.bind(user, domain, since, page.limit + 1)
			.all<InboxRow>();
		return inboxChangesOf(results.map(formatConversation), version, page.limit);
	}

	async getConversations(user: Address, key: ConversationKey): Promise<Conversation[]> {
		const {results} = await this.db
			.prepare(
				`${INBOX_SELECT} WHERE user = ?1 AND domain = ?2 AND namespace = ?3 AND conversationID = ?4 ORDER BY handle`,
			)
			.bind(user, key.domain, key.namespace, key.conversationID)
			.all<InboxRow>();
		return results.map(formatConversation);
	}

	async listConversations(
		user: Address,
		scope: {domain: string; namespace: string},
		page: {status?: ConversationStatus; handle?: string; before?: string; limit: number},
	): Promise<{conversations: Conversation[]; cursor?: string}> {
		const [time, conversationID, handle] =
			page.before === undefined ? [MAX_INTEGER, '', ''] : parseConversationCursor(page.before);
		// one statement per list, so each walks its index in order (idx_inbox_by_status, idx_inbox_all,
		// idx_inbox_handle_by_status, idx_inbox_handle_all)
		const status = page.status === undefined ? '' : `AND status = ${STATUS_VALUE[page.status]}`;
		const statement =
			page.handle === undefined
				? this.db
						.prepare(
							`${INBOX_SELECT} WHERE user = ?1 AND domain = ?2 AND namespace = ?3 ${status}
							AND (lastMessageAt, conversationID, handle) < (?4, ?5, ?6)
							ORDER BY lastMessageAt DESC, conversationID DESC, handle DESC LIMIT ?7`,
						)
						.bind(user, scope.domain, scope.namespace, time, conversationID, handle, page.limit + 1)
				: this.db
						.prepare(
							`${INBOX_SELECT} WHERE user = ?1 AND domain = ?2 AND namespace = ?3 AND handle = ?6 ${status}
							AND (lastMessageAt, conversationID) < (?4, ?5)
							ORDER BY lastMessageAt DESC, conversationID DESC LIMIT ?7`,
						)
						.bind(user, scope.domain, scope.namespace, time, conversationID, page.handle, page.limit + 1);
		const {results} = await statement.all<InboxRow>();
		const rows = results.slice(0, page.limit);
		const conversations = rows.map(formatConversation);
		if (results.length > page.limit) {
			const last = rows[rows.length - 1];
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

	async accept(member: Member, key: ConversationKey): Promise<void> {
		await this.db
			.prepare(
				`UPDATE Inbox SET status = ${InboxStatus.Accepted}, version = ${nextVersion('?1', '?2')}
				WHERE user = ?1 AND domain = ?2 AND namespace = ?3 AND conversationID = ?4 AND handle = ?5
					AND status <> ${InboxStatus.Accepted}`,
			)
			.bind(member.account, key.domain, key.namespace, key.conversationID, member.handle)
			.all();
	}

	async reject(member: Member, key: ConversationKey, other: Member, now: number): Promise<void> {
		const statements = [
			this.db
				.prepare(
					`UPDATE Inbox SET status = ${InboxStatus.Rejected}, version = ${nextVersion('?1', '?2')}
					WHERE user = ?1 AND domain = ?2 AND namespace = ?3 AND conversationID = ?4 AND handle = ?5
						AND status <> ${InboxStatus.Rejected}`,
				)
				.bind(member.account, key.domain, key.namespace, key.conversationID, member.handle),
		];
		// an account never blocks itself: rejecting its own other handle only moves the row
		if (other.account !== member.account) {
			statements.push(this.blockStatement(member.account, key.domain, other, now));
		}
		await this.db.batch(statements);
	}

	async block(user: Address, domain: string, target: BlockTarget, now: number): Promise<void> {
		if (target.account === user) {
			throw new MissivError('invalid_request', 'an account cannot block itself');
		}
		await this.blockStatement(user, domain, target, now).all();
	}

	private blockStatement(user: Address, domain: string, target: BlockTarget, now: number) {
		return this.db
			.prepare(
				`INSERT OR IGNORE INTO Blocks (domain, user, blocked, blockedHandle, timestamp) VALUES (?1, ?2, ?3, ?4, ?5)`,
			)
			.bind(domain, user, target.account, target.handle ?? ACCOUNT_BLOCK, now);
	}

	async unblock(user: Address, domain: string, target: BlockTarget): Promise<void> {
		await (
			target.handle === undefined
				? this.db
						.prepare(`DELETE FROM Blocks WHERE domain = ?1 AND user = ?2 AND blocked = ?3`)
						.bind(domain, user, target.account)
				: this.db
						.prepare(`DELETE FROM Blocks WHERE domain = ?1 AND user = ?2 AND blocked = ?3 AND blockedHandle = ?4`)
						.bind(domain, user, target.account, target.handle)
		).all();
	}

	async markRead(member: Member, key: ConversationKey, seq: number): Promise<void> {
		const reader = `(SELECT lastReadSeq FROM Inbox r
			WHERE r.user = ?1 AND r.domain = ?2 AND r.namespace = ?3 AND r.conversationID = ?4 AND r.handle = ?6)`;
		const other = membersOfConversationID(key.conversationID)?.find((candidate) => !sameMember(candidate, member));
		await this.db.batch([
			this.db
				.prepare(
					`UPDATE Inbox SET lastReadSeq = MIN(?5, lastSeq), version = ${nextVersion('?1', '?2')}
					WHERE user = ?1 AND domain = ?2 AND namespace = ?3 AND conversationID = ?4 AND handle = ?6
						AND MIN(?5, lastSeq) > lastReadSeq`,
				)
				.bind(member.account, key.domain, key.namespace, key.conversationID, seq, member.handle),
			// the read receipt: the reader's read point (moved or not) to the other
			// member's row, when both accounts share read receipts; raised only, at
			// most that row's lastSeq (a message hidden from the other member is not
			// one it may learn of)
			this.db
				.prepare(
					`UPDATE Inbox SET otherReadSeq = MIN(${reader}, lastSeq), version = ${nextVersion('?5', '?2')}
					WHERE user = ?5 AND domain = ?2 AND namespace = ?3 AND conversationID = ?4 AND handle = ?7
						AND NOT EXISTS (SELECT 1 FROM InboxSettings WHERE user IN (?1, ?5) AND domain = ?2 AND readReceipts = 0)
						AND MIN(${reader}, lastSeq) > otherReadSeq`,
				)
				.bind(
					member.account,
					key.domain,
					key.namespace,
					key.conversationID,
					other?.account ?? '',
					member.handle,
					other?.handle ?? '',
				),
		]);
	}

	async getSettings(user: Address, domain: string): Promise<InboxSettings> {
		const {results} = await this.db
			.prepare(`SELECT readReceipts FROM InboxSettings WHERE user = ?1 AND domain = ?2`)
			.bind(user, domain)
			.all<{readReceipts: number}>();
		return results[0] ? {readReceipts: Number(results[0].readReceipts) !== 0} : {...DEFAULT_INBOX_SETTINGS};
	}

	async setSettings(user: Address, domain: string, settings: Partial<InboxSettings>): Promise<InboxSettings> {
		const next = {...(await this.getSettings(user, domain)), ...definedOf(settings)};
		await this.db
			.prepare(
				`INSERT INTO InboxSettings (user, domain, readReceipts) VALUES (?1, ?2, ?3)
				ON CONFLICT (user, domain) DO UPDATE SET readReceipts = excluded.readReceipts`,
			)
			.bind(user, domain, next.readReceipts ? 1 : 0)
			.all();
		return next;
	}
}

/** The fields of `settings` that are set (an absent or undefined one keeps its value). */
export function definedOf(settings: Partial<InboxSettings>): Partial<InboxSettings> {
	return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
}
