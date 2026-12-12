// The store ports of direct messaging (ADR-0005), to the contract of ADR-0006.
// The routes speak only these; each platform implements them the way it scales
// best: one SQL implementation over `remote-sql` (`sql/`) serves Node.js
// (libSQL) and Bun (bun:sqlite); Cloudflare has D1 for the KeyDirectory and a
// Durable Object per conversation and per inbox (`platforms/cf-worker/src/stores/`).
// One contract suite (`packages/server/test/store-contract.ts`) runs against
// every implementation, so a platform cannot drift silently.
import type {SessionClaims} from '../session.js';
import type {
	ActionEditDomainUser,
	ActionRegisterDomainUser,
	Address,
	Conversation,
	ConversationStatus,
	InboxServerFrame,
	InboxSettings,
	Member,
	ResponseInboxChanges,
	Message,
	MessageToSend,
	PublicKey,
	ResponseGetDomainUser,
	ResponseGetKeySet,
	String0x,
} from '@missiv/common';

/** Where a conversation is: every table, cursor and sequence space is keyed by the triple (ADR-0006). */
export type ConversationKey = {domain: string; namespace: string; conversationID: string};

/**
 * What a block names (ADR-0008): a member (`account` as `handle`), or with no
 * `handle` the whole account, every handle of it. The blocker is always a
 * whole account (every handle of it).
 */
export type BlockTarget = {account: Address; handle?: string};

/**
 * KeyDirectory: domain users, their key sets and the wallets' ownership
 * signatures over them. Read-heavy, rarely written. It also holds the small
 * replay set of the two signed routes that must not run twice (`/session`,
 * `register`, ADR-0006 "Sessions and replay"), since both live next to the
 * directory on every platform (D1 on Cloudflare).
 */
export interface KeyDirectory {
	/**
	 * register (or replace) the current key set of (address, domain); 409 `conflict` for a key set of another (user, domain).
	 * `verifiedAtBlock`: the block the account's code accepted the proof at, for a contract account (`recordVerification`)
	 */
	register(
		address: Address,
		keyRef: String0x,
		timestampMS: number,
		action: ActionRegisterDomainUser,
		verifiedAtBlock?: number,
	): Promise<void>;
	/**
	 * record that the account's code accepted the key set's ownership proof `ownershipSignature` at
	 * `block` (ADR-0007): its `verifiedAtBlock` becomes `block` if that is later and the stored proof is
	 * still that one (a registration may have replaced it meanwhile), and stays otherwise
	 */
	recordVerification(
		domain: string,
		address: Address,
		keyRef: String0x,
		ownershipSignature: String0x,
		block: number,
	): Promise<void>;
	editUser(address: Address, timestampMS: number, action: ActionEditDomainUser): Promise<void>;
	/** the account's current key set in the domain and its profile there */
	getDomainUser(domain: string, address: Address): Promise<ResponseGetDomainUser>;
	/** the domain user whose CURRENT key set has this signing key: none for a replaced one */
	getDomainUserBySigningKey(signingKey: PublicKey): Promise<ResponseGetDomainUser>;
	/** a key set registered in the domain, current or replaced */
	getKeySet(domain: string, keyRef: String0x): Promise<ResponseGetKeySet>;
	/** record a request signature until `expiresAt`; false when it was already recorded (a replay) */
	acceptRequestSignature(signature: string, expiresAt: number, now: number): Promise<boolean>;
}

/**
 * What one member's inbox row must become after a message: applied only when
 * `seq` is above the row's `lastSeq` (idempotent and monotonic, ADR-0006), so a
 * retried or reordered update changes nothing.
 */
export type InboxUpdate = ConversationKey & {
	/** the account whose row it is */
	user: Address;
	/** the handle of the member whose row it is ('' for none): an account has a row per handle (ADR-0008) */
	handle: string;
	seq: number;
	lastMessageAt: number;
	/**
	 * the sender's own message: its row becomes (or starts) `accepted`, read up
	 * to `seq`; the recipient's starts `unaccepted` (or `accepted`, `accepted`
	 * below) and keeps its status and `lastReadSeq`
	 */
	own: boolean;
	/**
	 * the recipient's row starts (or becomes) `accepted`, unread: a message
	 * between two handles of one account is never a request (ADR-0008)
	 */
	accepted?: boolean;
};

/** What `Inbox.changes` answers: the wire's `ResponseInboxChanges`. */
export type InboxChanges = ResponseInboxChanges;

/**
 * A recipient a new message is pushed to: registered in the domain, not the
 * sender's account, not one who blocked them. `handle`: which of its handles
 * the message is for.
 */
export type PushRecipient = {address: Address; handle: string; appOrigin: string};

export type AppendResult =
	/** stored under the next seq */
	| {
			status: 'appended';
			message: Message;
			/** the account it is hidden from (one who blocked the sender), if any */
			hiddenFrom?: Address;
			/** whom to push it to: loaded in the send itself, no further read */
			pushTo: PushRecipient[];
			/**
			 * the inbox updates this store did NOT apply and does not own, for the
			 * caller to apply with `Inbox.update`. The SQL store applies both members'
			 * rows in the append's transaction and returns none; Cloudflare's
			 * Conversation object applies them itself on the members' Inbox objects
			 * and retries them by alarm until acknowledged, so it returns none either.
			 * A store that leaves its members' inboxes to the caller returns them.
			 */
			pendingInboxUpdates: InboxUpdate[];
	  }
	/** a retry: this messageID is stored with the same signature */
	| {status: 'duplicate'; message: Message}
	/** this messageID is stored with another signature */
	| {status: 'conflict'};

/**
 * ConversationStore: per conversation `(domain, namespace, conversationID)`, its
 * messages, appended with a per-conversation seq the store assigns. The one
 * serialization point of a conversation.
 */
export interface ConversationStore {
	/**
	 * Append a message checked by the caller (signature, window, sender), from
	 * member `sender` to member `recipient` (a 1:1 conversation, ADR-0008):
	 * dedup by messageID, the domain-level block check (a message from a sender
	 * the recipient's account blocked, as its account or as this member, is
	 * stored hidden from the recipient and acknowledged as any other), the next
	 * seq, and the members' inbox rows (the recipient's accepted when it is
	 * another handle of the sender's account). Statements bounded, whatever the
	 * history.
	 */
	append(message: MessageToSend, members: {sender: Member; recipient: Member}, now: number): Promise<AppendResult>;
	/** a page of messages for the account `reader`, by seq (see `ActionListMessages`), never one hidden from it */
	listMessages(
		reader: Address,
		key: ConversationKey,
		page: {after?: number; before?: number; limit: number},
	): Promise<{messages: Message[]; hasMore: boolean}>;
}

/**
 * Inbox: per user (an account), their conversation list (ordered by last
 * message, filtered by status and by handle, with unread state from
 * `lastReadSeq`), one row per member the account is in each conversation
 * (ADR-0008), and their domain-level blocks. Its live side (pushed frames) is
 * `LiveInbox`.
 *
 * Every change of a row gives it the user's next inbox version in the domain
 * (`Conversation.version`, `@missiv/common`'s inbox.ts): a write that changes
 * nothing (an update at or below `lastSeq`, an accept of an accepted row, a
 * markRead that reads nothing new) takes none, and `unblock` changes no row.
 */
export interface Inbox {
	/** apply an update if its seq is above the row's `lastSeq`; a no-op otherwise */
	update(update: InboxUpdate): Promise<void>;
	/**
	 * the user's rows in `domain` (every namespace) changed after the version
	 * `since`, oldest change first, at most `limit` (the polling transport,
	 * `POST /api/inbox/changes`): `unchanged` when none did; every row when
	 * `since` is above the inbox's version
	 */
	changes(user: Address, domain: string, page: {since: number; limit: number}): Promise<InboxChanges>;
	/** the user's rows of a conversation (what `conversation` frames carry): none, one, or two (two of its handles) */
	getConversations(user: Address, key: ConversationKey): Promise<Conversation[]>;
	/** a page of the user's rows; `handle` keeps one handle's (see `ActionListConversations`) */
	listConversations(
		user: Address,
		scope: {domain: string; namespace: string},
		page: {status?: ConversationStatus; handle?: string; before?: string; limit: number},
	): Promise<{conversations: Conversation[]; cursor?: string}>;
	/** accept the row of `member` */
	accept(member: Member, key: ConversationKey): Promise<void>;
	/** reject the row of `member`, and block the member `other` from `member`'s account in the domain */
	reject(member: Member, key: ConversationKey, other: Member, now: number): Promise<void>;
	/** `user` blocks `target` in the domain (a member, or a whole account); never its own account */
	block(user: Address, domain: string, target: BlockTarget, now: number): Promise<void>;
	/** lift `user`'s block of `target` (with a handle); with none, every block of that account */
	unblock(user: Address, domain: string, target: BlockTarget): Promise<void>;
	/**
	 * lastReadSeq = max(lastReadSeq, min(seq, lastSeq)) of `member`'s row; then,
	 * when both members' accounts share read receipts in the domain, the other
	 * member's row takes it as its `otherReadSeq` (raised only, at most that
	 * row's `lastSeq`, with the other account's next inbox version), even when
	 * `member`'s own row did not move (its own message had moved it).
	 */
	markRead(member: Member, key: ConversationKey, seq: number): Promise<void>;
	/** the user's settings in the domain, the defaults where it set none */
	getSettings(user: Address, domain: string): Promise<InboxSettings>;
	/** change the fields given, keep the others; answers the settings now */
	setSettings(user: Address, domain: string, settings: Partial<InboxSettings>): Promise<InboxSettings>;
}

/**
 * The Inbox's live side (ADR-0005, ADR-0006 "Live channel"): the frames pushed
 * to a user's open sockets in a domain. On Node.js and Bun an in-process
 * registry of the sockets (`createInProcessLiveInbox`); this interface is the
 * seam a fan-out bus between several instances would implement (none is built:
 * spec `scalable-direct-messaging`, out of scope), which is why both calls are
 * asynchronous although the in-process one is not.
 */
export interface LiveInbox {
	/** push `frames` to every socket of `user` in `domain` (none open: nothing happens) */
	publish(domain: string, user: Address, frames: InboxServerFrame[]): Promise<void>;
	/** whether `user` has an open socket in `domain` (to skip a Web Push, `PUSH_SKIP_WHEN_ONLINE`) */
	isOnline(domain: string, user: Address): Promise<boolean>;
}

/** A socket of the live channel, as a platform's WebSocket server hands it over. */
export type LiveConnection = {
	send(data: string): void;
	close(code: number, reason: string): void;
};

/**
 * A live inbox whose sockets are held elsewhere, by an object that also pushes
 * its own frames whenever the inbox changes (Cloudflare: the user's Inbox
 * Durable Object, which holds its sockets and its rows). The server checks the
 * session token at the upgrade and hands the request over; it publishes
 * nothing itself. `isOnline` is for the push skip (`PUSH_SKIP_WHEN_ONLINE`).
 */
export interface LiveInboxRouter {
	isOnline(domain: string, user: Address): Promise<boolean>;
	/** the response to an upgrade request whose token has been checked: the socket, accepted where the user's inbox is */
	accept(request: Request, claims: SessionClaims): Promise<Response>;
}

/** A `LiveInbox` that also holds the sockets accepted by this process. */
export interface LiveInboxHost extends LiveInbox {
	/** add an accepted socket of (`domain`, `user`); returns what removes it */
	connect(domain: string, user: Address, connection: LiveConnection): () => void;
}

/** The three ports a server runs on. */
export type Stores = {
	keys: KeyDirectory;
	conversations: ConversationStore;
	inbox: Inbox;
};
