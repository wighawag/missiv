// Member handles on the client (ADR-0008). A member of a conversation is an
// account and a handle, the app's label inside the account (conquest: an
// empire id). missiv proves the account and never the handle: whether the
// account may speak for the handle is the APP's truth (conquest: the empire's
// owner or controller on chain), which the app gives the client as a
// `HandleResolver`. With it the client marks a message whose sender account
// did not hold the handle it claims, and shows a handle that changed accounts:
// a transfer starts a new conversation (the old one stays the former holder's,
// encrypted to its keys), so a counterpart's view of the handle merges the
// conversations it had with each holder, with a marker where the holder
// changed (`handleTimeline`). missiv's server enforces none of it.
//
// A resolver whose source can lag (an indexer behind the chain, a replica, a
// cache) says how far it has synced, `knownUntil`: a message stored after
// that is `pending` (the resolver cannot judge it yet), never `not-held`. The
// app keeps a pending message, does not move its own processing cursor past it
// (missiv's read point, `markRead`, is about reading, and may cover it), and
// opens it again once the resolver has advanced: a handle status is never cached,
// so opening a message again is the re-check (a resolver with `onAdvance`
// lets missiv's conversation store do that on its own).
import type { Address } from '@missiv/common';

/**
 * One account's holding of a handle: from `from` until `until` (ms since the
 * epoch, the app's clock of record, e.g. the block times of the transfers);
 * either open when unknown. The current holder's has no `until`.
 */
export type HandleHolding = { account: Address; from?: number; until?: number };

/**
 * What a resolver knows of a handle: its holdings, oldest first (the current
 * one last), as far back as the app knows them, an empty list for a handle
 * nobody holds; and, for a source that can lag, `knownUntil`: the time (same
 * clock as the holdings) up to which its source has synced. It promises that
 * the holdings are complete and right up to `knownUntil`; past it, a change
 * may not be in them yet (in particular, the current holder's open-ended
 * holding is vouched for only up to it). Without `knownUntil`, the holdings
 * are taken as right at every time.
 */
export type HandleKnowledge = { holdings: HandleHolding[]; knownUntil?: number };

/**
 * The app's truth of who holds a handle (`HandleKnowledge`). A failure to
 * answer (the chain unreachable) throws: it is no verdict on any message.
 * `onAdvance`, when the resolver can tell, calls `listener` whenever its
 * source has advanced (`knownUntil` moved, or holdings changed), so a pending
 * message can be checked again; returns what stops it.
 */
export type HandleResolver = {
	holdings(handle: string, scope: { domain: string; namespace: string }): Promise<HandleKnowledge>;
	onAdvance?(listener: () => void): () => void;
};

/**
 * How a message's sender handle reads: `held` (the sender's account held it
 * when the server stored the message), `not-held` (it did not: another
 * account's handle, or claimed after a transfer), `pending` (stored after the
 * resolver's `knownUntil`: it cannot judge it yet; keep the message and check
 * it again), or `unchecked` (no resolver).
 * "When" is the server's timestamp, never the message's ULID, whose time is
 * its signer's choice (ADR-0007's caveat); a server could misdate a message,
 * not forge its signature.
 */
export type HandleStatus = 'held' | 'not-held' | 'pending' | 'unchecked';

const lower = (address: string) => address.toLowerCase();

/** Whether `holding` covers the time `at` (an open end covers everything on its side). */
function covers(holding: HandleHolding, at: number): boolean {
	return (
		(holding.from === undefined || holding.from <= at) &&
		(holding.until === undefined || at < holding.until)
	);
}

/** The account holding the handle at `at` (undefined: nobody, as far as the holdings say). */
export function holderAt(holdings: HandleHolding[], at: number): Address | undefined {
	return holdings.find((holding) => covers(holding, at))?.account;
}

/** The account holding the handle now: the holding with no `until`. */
export function currentHolder(holdings: HandleHolding[]): Address | undefined {
	return holdings.find((holding) => holding.until === undefined)?.account;
}

/** Whether `account` held the handle at `at`. */
export function heldAt(holdings: HandleHolding[], account: Address, at: number): boolean {
	return holdings.some(
		(holding) => lower(holding.account) === lower(account) && covers(holding, at)
	);
}

/** The status of a sender handle (see `HandleStatus`); '' (no handle) is always the account's own. */
export async function checkSenderHandle(
	message: {
		domain: string;
		namespace: string;
		sender: Address;
		senderHandle: string;
		serverTimestamp: number;
	},
	handles: HandleResolver | undefined
): Promise<HandleStatus> {
	if (message.senderHandle === '') {
		return 'held';
	}
	if (!handles) {
		return 'unchecked';
	}
	const { holdings, knownUntil } = await handles.holdings(message.senderHandle, {
		domain: message.domain,
		namespace: message.namespace
	});
	if (knownUntil !== undefined && message.serverTimestamp > knownUntil) {
		return 'pending';
	}
	return heldAt(holdings, message.sender, message.serverTimestamp) ? 'held' : 'not-held';
}

/** What a counterpart's view of one handle shows: messages, and where the handle changed accounts. */
export type HandleTimelineEntry<M> =
	| {
			type: 'message';
			message: M;
			/**
			 * stored after the resolver's `knownUntil`: who held the handle then is not
			 * known yet (a transfer may be missing before it), so show it as provisional
			 * ("checking sender"), and build the timeline again once the resolver advances
			 */
			provisional?: true;
	  }
	| {
			type: 'transfer';
			handle: string;
			/** the former holder, when known */
			from?: Address;
			to: Address;
			/** when, on the app's clock of record */
			at: number;
	  };

/**
 * One handle's history as its counterpart saw it: the messages of every
 * conversation it had with that handle (one per account that held it, each
 * `{account, messages}`), merged by server time (then seq), with a `transfer`
 * marker at each change of holder the holdings date. A thread whose account
 * is not `currentHolder` is the former holder's: show it read-only, and send
 * to the current holder. The new holder can read none of the old history (it
 * was encrypted to the former holder's keys).
 *
 * With the resolver's `knownUntil`, every message stored after it is
 * `provisional`: the holdings (the current holder's open-ended one included)
 * are vouched for only up to `knownUntil`, so a transfer after it may still be
 * missing. Markers are placed as the holdings date them, whatever `knownUntil`
 * (a resolver only reports what it saw). Decided so (task
 * `handle-resolver-known-until`) rather than cutting the open-ended holding at
 * `knownUntil`, which would draw a transfer to nobody that never happened.
 */
export function handleTimeline<M extends { serverTimestamp: number; seq: number }>(params: {
	handle: string;
	threads: { account: Address; messages: M[] }[];
	holdings: HandleHolding[];
	knownUntil?: number;
}): HandleTimelineEntry<M>[] {
	type Dated = { at: number; order: number; seq: number; entry: HandleTimelineEntry<M> };
	const dated: Dated[] = [];
	params.holdings.forEach((holding, i) => {
		if (i === 0 || holding.from === undefined) return;
		dated.push({
			at: holding.from,
			// a marker before the messages of its instant
			order: 0,
			seq: 0,
			entry: {
				type: 'transfer',
				handle: params.handle,
				from: params.holdings[i - 1].account,
				to: holding.account,
				at: holding.from
			}
		});
	});
	for (const thread of params.threads) {
		for (const message of thread.messages) {
			const provisional =
				params.knownUntil !== undefined && message.serverTimestamp > params.knownUntil;
			dated.push({
				at: message.serverTimestamp,
				order: 1,
				seq: message.seq,
				entry: provisional
					? { type: 'message', message, provisional: true }
					: { type: 'message', message }
			});
		}
	}
	dated.sort((a, b) => a.at - b.at || a.order - b.order || a.seq - b.seq);
	return dated.map((item) => item.entry);
}
