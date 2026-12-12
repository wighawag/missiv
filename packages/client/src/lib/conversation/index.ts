import type { Readable } from 'svelte/store';
import {
	getConversationID,
	inboxConversationKey,
	ulidAt,
	type Address,
	type KeySet,
	type Message,
	type PublicKeySet,
	type ResponseSendMessage
} from '@missiv/common';
import type { MissivRegistration, MissivRegistrationStore } from '$lib/registration/index.js';
import { API, MissivAPIError, type FetchFunction } from '$lib/API.js';
import {
	activeStore,
	retryUntilDone,
	toStoreError,
	type StoreError
} from '$lib/utils/lifecycle.js';
import {
	openInboxChannel,
	type CreateInboxSocket,
	type InboxTransportOption
} from '$lib/inbox/index.js';
import {
	composeIntroduction,
	composeMessage,
	openMessage,
	verifyDomainUser,
	type OpenedMessage
} from '$lib/messages.js';
import { checkSenderHandle, type HandleResolver, type HandleStatus } from '$lib/handles.js';

/** A message the server returned for another scope than the thread asked for: never opened. */
function notThisConversation(message: Message): OpenedMessage {
	const { content: _, ...rest } = message;
	return {
		...rest,
		error: { code: 'unverified', message: 'this message is not from this conversation' }
	};
}

export type OtherUser = {
	address: Address;
	/** the other member's handle in its account ('' for none, ADR-0008) */
	handle?: string;
	name?: string;
	/** the other user's current key set, set only once its ownership proof is verified */
	keySet?: PublicKeySet;
	/** the server returned a key set whose ownership proof does not verify: nothing is encrypted to it */
	unverifiedKey?: boolean;
};

/** A conversation of two members: the account of the registration (as `handle`) and `otherUser` (as its handle). */
export type ConversationState = { error?: StoreError; otherUser: OtherUser } & (
	| // no registered account
	{ step: 'Idle'; conversationID: undefined }
	// fetching the newest messages for the first time
	| { step: 'Fetching'; conversationID: string }
	// fetched, then kept current by the live inbox channel (each new message
	// pushed, what was missed synced by seq after a reconnection); in seq order,
	// newest last; each message opened on its own. `otherReadSeq` is the other
	// user's read receipt: every message at or below it is read (0 while either
	// of the two shares no read receipts, or none came yet)
	| { step: 'Fetched'; conversationID: string; messages: OpenedMessage[]; otherReadSeq: number }
);

/** Whether the thread is in front of the user, and when that changes (a page's visibility by default). */
export type ConversationVisibility = {
	visible(): boolean;
	/** call `listener` when `visible()` may have changed; returns what stops it */
	onChange(listener: () => void): () => void;
};

/** The page's visibility (`document.visibilityState`); always visible where there is no document. */
export const documentVisibility: ConversationVisibility = {
	visible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
	onChange(listener) {
		if (typeof document === 'undefined') return () => {};
		document.addEventListener('visibilitychange', listener);
		return () => document.removeEventListener('visibilitychange', listener);
	}
};

export type CurrentConversation = Readable<ConversationState> & {
	/** send encrypted (`pairwise-v1`) to the other user's verified key set; refused when there is none */
	sendMessage(text: string): Promise<void>;
	/** send in clear, readable by the server: only when asked, to reach a user with no verified key set */
	sendIntroduction(text: string): Promise<void>;
};

/**
 * One conversation of two, while subscribed: the newest page over HTTP once,
 * then the live inbox channel (`openInboxChannel`, one channel shared with the
 * account's other stores, on its socket or polling): every new message is
 * passed on and opened once (`openMessage`, each seq once), and after every
 * (re)connection a `sync` asks for what came after the last seq it has. The
 * store itself polls nothing. A message this store sends is shown from the
 * send's answer, its echo on the channel ignored.
 */
export function openOneConversation(params: {
	registration: MissivRegistrationStore;
	endpoint: string;
	domain: string;
	namespace: string;
	/** which of the account's handles this thread is (ADR-0008; '' or absent for none) */
	handle?: string;
	/** the other member: an account, and its handle ('' or absent for none; may be another handle of this account) */
	otherUser: { address: Address; handle?: string; name?: string };
	/**
	 * the app's truth of who holds a handle (ADR-0008): each message with a
	 * sender handle is shown with `senderHandleStatus` (`unchecked` without one).
	 * A `pending` one (stored after the resolver's `knownUntil`) is checked again
	 * at each `onAdvance` of the resolver, when it has one; without it, the app
	 * re-opens the thread (or the message, `openMessage`) once its source advanced
	 */
	handles?: HandleResolver;
	/**
	 * accept the conversation (once) and mark it read up to each newer message
	 * shown while `visibility` says it is visible (a read receipt to the other
	 * user, when both share them)
	 */
	markAsAcceptedAndRead?: boolean;
	/** when the thread counts as seen (default: the page's visibility, `documentVisibility`) */
	visibility?: ConversationVisibility;
	/** the fetch the API calls go through (the in-process server in tests) */
	fetch?: FetchFunction;
	/** how the live channel's socket is made (default: `new WebSocket(url, protocols)`) */
	createWebSocket?: CreateInboxSocket;
	/** the first delay before a retry (a failed fetch, a lost socket), doubled up to 30 s (default 1 s) */
	retryDelayMs?: number;
	/** how often the live channel's socket sends its heartbeat `ping` (default 30 s) */
	heartbeatIntervalMs?: number;
	/** how long it waits for an answer before it gives the socket up and reconnects (default 10 s) */
	heartbeatTimeoutMs?: number;
	/** how the live channel reaches the server: `socket`, `poll`, or `auto` (default: the socket, polling when it keeps failing) */
	transport?: InboxTransportOption;
	/** the live channel's polling interval (default 5 s) */
	pollIntervalMs?: number;
}): CurrentConversation {
	const api = new API(params.endpoint, params.fetch ? { fetch: params.fetch } : undefined);
	const { domain, namespace } = params;
	const handle = params.handle ?? '';
	const otherHandle = params.otherUser.handle ?? '';
	// a key is only ever the one this store verified
	const initialOther: OtherUser = {
		address: params.otherUser.address,
		handle: otherHandle,
		name: params.otherUser.name
	};

	/** the account of the current run, and how to show a message it sent */
	let current:
		| {
				address: Address;
				keySet: KeySet;
				conversationID: string;
				add(messages: Message[]): Promise<void>;
		  }
		| undefined;

	const store = activeStore<MissivRegistration, ConversationState>({
		source: params.registration,
		key: (registration) => (registration.step === 'Registered' ? registration.address : ''),
		initial: { step: 'Idle', conversationID: undefined, otherUser: initialOther },
		run(registration, ctx) {
			if (registration.step !== 'Registered') {
				current = undefined;
				ctx.set({ step: 'Idle', conversationID: undefined, otherUser: initialOther });
				return;
			}
			const address = registration.address;
			const keySet = registration.keySet;
			const privateKey = keySet.signing.privateKey;
			const conversationID = getConversationID(
				{ account: address, handle },
				{ account: params.otherUser.address, handle: otherHandle }
			);
			const syncKey = inboxConversationKey({ namespace, conversationID });
			const reader = { address, domain, keySet };
			ctx.set({ step: 'Fetching', conversationID, otherUser: initialOther });
			let lastMarked = 0;
			/** the other user's read receipt, from this conversation's newest inbox row */
			let otherReadSeq = 0;
			let rowVersion = -1;
			const visibility = params.visibility ?? documentVisibility;
			let accepted = false;
			let marking: Promise<void> = Promise.resolve();
			/** every seq opened or being opened, so each is opened once */
			const known = new Set<number>();
			/** the openings in flight, by seq */
			const opening = new Map<number, Promise<void>>();
			/** seqs whose opening failed (a key set fetch): the sync cursor stays below them */
			const failed = new Set<number>();
			let opened: OpenedMessage[] = [];
			/** a recheck of the pending messages is running, and another was asked meanwhile */
			let rechecking = false;
			let recheckAgain = false;
			/** how many times the resolver advanced while this run is active (a message opened across one is checked again) */
			let advances = 0;
			let fetched = false;
			let stopFetch: (() => void) | undefined;

			const setError = (message: string) => (err: unknown) =>
				ctx.update((state) => ({ ...state, error: toStoreError(message, err) }));

			/** the in-scope seqs this run has received, from any source */
			const received = new Set<number>();
			/**
			 * The seq up to which this run provably has every message: the newest
			 * page's top, then each next seq as it arrives. Not simply the newest
			 * seq held: a send's own answer, or a push overtaking an earlier one
			 * (each send is delivered on its own), can be newer than a message
			 * missed while the socket was down, and a sync after it would skip it.
			 * A gap that never fills (a message hidden from this reader, by its
			 * block) keeps it there: each sync then asks again from that gap, and
			 * what it already has is not opened twice.
			 */
			let synced = 0;
			function advance() {
				while (received.has(synced + 1)) synced++;
			}

			/** the seq a sync asks after: the complete prefix, below any it failed to open */
			function cursor(): number {
				return failed.size > 0 ? Math.min(synced, Math.min(...failed) - 1) : synced;
			}

			async function resolveOtherKey() {
				const { otherUser } = ctx.get();
				if (otherUser.keySet) {
					return;
				}
				const { domainUser } = await api.getDomainUser({
					type: 'getDomainUser',
					address: otherUser.address,
					domain
				});
				if (!domainUser) {
					return;
				}
				const verified = await verifyDomainUser(
					domainUser,
					{ address: otherUser.address, domain },
					params.registration.identity
				);
				ctx.update((state) => ({
					...state,
					otherUser: verified
						? {
								...state.otherUser,
								keySet: domainUser.keySet,
								name: domainUser.name ?? state.otherUser.name,
								unverifiedKey: false
							}
						: { ...state.otherUser, unverifiedKey: true }
				}));
			}

			function publish() {
				if (!fetched || !ctx.active) return;
				ctx.update((state) => ({
					step: 'Fetched',
					conversationID,
					otherUser: state.otherUser,
					messages: opened,
					otherReadSeq
				}));
				markIfNeeded();
			}

			function markIfNeeded() {
				const newest = opened[opened.length - 1];
				if (!params.markAsAcceptedAndRead || !newest || newest.seq <= lastMarked) return;
				// not in front of the user: read only once it is
				if (!visibility.visible()) return;
				lastMarked = newest.seq;
				const seq = newest.seq;
				marking = marking
					.then(async () => {
						if (!accepted) {
							await api.accept(
								{ type: 'accept', domain, namespace, conversationID, handle },
								{ privateKey }
							);
							accepted = true;
						}
						await api.markRead(
							{ type: 'markRead', domain, namespace, conversationID, handle, seq },
							{ privateKey }
						);
					})
					.catch(setError('failed to mark the conversation read'));
			}

			/**
			 * Open the messages not yet known and add them in seq order. A message the
			 * server returns for another scope (domain, namespace or conversation) is
			 * not this thread's: shown as unverified, never opened.
			 */
			async function add(messages: Message[]) {
				// a seq being opened (its echo raced the send's answer) is awaited, not opened twice
				const inFlight = messages.flatMap((message) => {
					const promise = opening.get(message.seq);
					return promise ? [promise] : [];
				});
				const fresh = messages.filter((message) => !known.has(message.seq));
				for (const message of fresh) known.add(message.seq);
				for (const message of messages) {
					if (
						message.domain === domain &&
						message.namespace === namespace &&
						message.conversationID === conversationID
					) {
						received.add(message.seq);
					}
				}
				advance();
				if (fresh.length === 0) {
					await Promise.all(inFlight);
					return;
				}
				// an advance of the resolver while these open is not seen by them: checked again below
				const advancesAtStart = advances;
				const settled = Promise.allSettled(
					fresh.map((message) =>
						message.domain === domain &&
						message.namespace === namespace &&
						message.conversationID === conversationID
							? openMessage(message, reader, api, params.registration.identity, params.handles)
							: Promise.resolve(notThisConversation(message))
					)
				).then((results) => {
					if (!ctx.active) return;
					const done: OpenedMessage[] = [];
					results.forEach((result, i) => {
						const seq = fresh[i].seq;
						if (result.status === 'fulfilled') {
							failed.delete(seq);
							done.push(result.value);
						} else {
							// opened again when a sync brings it back
							known.delete(seq);
							failed.add(seq);
							setError('failed to open a message')(result.reason);
						}
					});
					opened = [...opened, ...done].sort((a, b) => a.seq - b.seq);
					publish();
					if (
						advances !== advancesAtStart &&
						done.some((m) => !m.error && m.senderHandleStatus === 'pending')
					) {
						void recheckPending();
					}
				});
				for (const message of fresh) opening.set(message.seq, settled);
				try {
					await Promise.all([settled, ...inFlight]);
				} finally {
					for (const message of fresh) {
						if (opening.get(message.seq) === settled) opening.delete(message.seq);
					}
				}
			}

			async function fetchNewest() {
				await resolveOtherKey();
				const page = await api.listMessages(
					{ type: 'listMessages', domain, namespace, conversationID },
					{ privateKey }
				);
				if (!ctx.active) return;
				// the newest page holds every message up to its top
				const top = Math.max(
					0,
					...page.messages
						.filter(
							(message) =>
								message.namespace === namespace && message.conversationID === conversationID
						)
						.map((message) => message.seq)
				);
				await add(page.messages);
				synced = Math.max(synced, top);
				advance();
				fetched = true;
				publish();
				// what arrived between the page's read and the socket's opening
				await channel.sync({ [syncKey]: cursor() });
			}

			function startFetching() {
				if (stopFetch) return;
				stopFetch = retryUntilDone(
					ctx,
					fetchNewest,
					setError('failed to fetch the messages'),
					params.retryDelayMs
				);
			}

			const channel = openInboxChannel({
				endpoint: params.endpoint,
				domain,
				privateKey,
				api,
				createWebSocket: params.createWebSocket,
				reconnectDelayMs: params.retryDelayMs,
				heartbeatIntervalMs: params.heartbeatIntervalMs,
				heartbeatTimeoutMs: params.heartbeatTimeoutMs,
				transport: params.transport,
				pollIntervalMs: params.pollIntervalMs
			});
			const unsubscribe = channel.subscribe({
				onOpen() {
					ctx.update(({ error: _, ...state }) => state as ConversationState);
					if (fetched) {
						channel.sync({ [syncKey]: cursor() });
					} else {
						startFetching();
					}
				},
				onMessage(message) {
					if (
						message.domain === domain &&
						message.namespace === namespace &&
						message.conversationID === conversationID
					) {
						add([message]).catch(setError('failed to open a message'));
					}
				},
				onConversation(conversation) {
					if (
						conversation.domain !== domain ||
						conversation.namespace !== namespace ||
						conversation.conversationID !== conversationID ||
						// between two handles of this account, the other row is the other thread's
						(conversation.handle ?? '') !== handle
					) {
						return;
					}
					// rows may repeat or come out of order: the newest change wins
					const version = typeof conversation.version === 'number' ? conversation.version : 0;
					if (version < rowVersion) return;
					rowVersion = version;
					const next = conversation.otherReadSeq ?? 0;
					if (next === otherReadSeq) return;
					otherReadSeq = next;
					publish();
				},
				onError(err) {
					// without the channel, the history still shows
					startFetching();
					setError('the live inbox is not connected')(err);
				}
			});

			/**
			 * The resolver advanced: the messages shown `pending` are checked again
			 * (one pass at a time, another queued behind it when it advances meanwhile).
			 */
			async function recheckPending() {
				if (rechecking) {
					recheckAgain = true;
					return;
				}
				rechecking = true;
				try {
					do {
						recheckAgain = false;
						const pending = opened.filter((m) => !m.error && m.senderHandleStatus === 'pending');
						if (pending.length === 0) break;
						// each on its own: a resolver call that throws leaves that message pending
						const results = await Promise.allSettled(
							pending.map((m) => checkSenderHandle(m as Message & typeof m, params.handles))
						);
						if (!ctx.active) return;
						const bySeq = new Map<number, HandleStatus>();
						let failure: unknown;
						results.forEach((result, i) => {
							if (result.status === 'fulfilled') bySeq.set(pending[i].seq, result.value);
							else failure = result.reason;
						});
						opened = opened.map((m) =>
							!m.error && bySeq.has(m.seq) ? { ...m, senderHandleStatus: bySeq.get(m.seq) } : m
						);
						if (failure === undefined) {
							// a pass that judged every message clears an earlier failure's error
							ctx.update((state) =>
								state.error?.message.startsWith('failed to check a sender handle')
									? ({ ...state, error: undefined } as ConversationState)
									: state
							);
						} else {
							setError('failed to check a sender handle')(failure);
						}
						publish();
					} while (recheckAgain && ctx.active);
				} finally {
					rechecking = false;
				}
			}
			const stopAdvance = params.handles?.onAdvance?.(() => {
				advances++;
				void recheckPending();
			});

			const stopVisibility = visibility.onChange(() => markIfNeeded());
			const run = { address, keySet, conversationID, add };
			current = run;
			return () => {
				stopVisibility();
				stopAdvance?.();
				unsubscribe();
				stopFetch?.();
				if (current === run) current = undefined;
			};
		}
	});

	function requireRun() {
		if (!current) {
			throw new Error(`no registered account (or the conversation has no subscriber)`);
		}
		return current;
	}

	/**
	 * Send a composed message; when the server refuses its messageID as `stale`
	 * (this device's clock is off), compose it once more under a messageID of
	 * the server's time.
	 */
	async function send(
		run: NonNullable<typeof current>,
		compose: (messageID?: string) => ReturnType<typeof composeMessage>
	) {
		const options = { privateKey: run.keySet.signing.privateKey };
		let message = await compose();
		let answer: ResponseSendMessage;
		try {
			answer = await api.sendMessage({ type: 'sendMessage', message }, options);
		} catch (err) {
			const serverTime = (err as MissivAPIError)?.details as { serverTime?: number } | undefined;
			if (!(err instanceof MissivAPIError && err.code === 'stale' && serverTime?.serverTime)) {
				throw err;
			}
			message = await compose(ulidAt(serverTime.serverTime));
			answer = await api.sendMessage({ type: 'sendMessage', message }, options);
		}
		// shown at once, whether or not the live channel is connected; its echo is ignored
		await run.add([{ ...message, ...answer }]).catch(() => {});
	}

	async function sendMessage(text: string) {
		const run = requireRun();
		const { otherUser } = store.get();
		const keySet = otherUser.keySet;
		if (!keySet) {
			throw new Error(
				otherUser.unverifiedKey
					? `the other user's key set is not proven by their wallet: nothing is sent`
					: `the other user has no key set yet: send an introduction in clear with sendIntroduction`
			);
		}
		await send(run, (messageID) =>
			composeMessage({
				destination: { domain, namespace },
				sender: { ...run, handle },
				recipient: { address: otherUser.address, handle: otherHandle, keySet },
				text,
				messageID
			})
		);
	}

	async function sendIntroduction(text: string) {
		const run = requireRun();
		await send(run, (messageID) =>
			composeIntroduction({
				destination: { domain, namespace },
				sender: { ...run, handle },
				recipient: { address: params.otherUser.address, handle: otherHandle },
				text,
				messageID
			})
		);
	}

	return { subscribe: store.subscribe, sendMessage, sendIntroduction };
}
