// Member handles (ADR-0008) end to end, through @missiv/client against the
// in-process server: a member is an account and the app's handle in it
// (conquest: an empire), so two accounts with two empires each have one thread
// per pair of empires, each empire its own inbox; two empires of one account
// talk; blocks name a member or a whole account; pushes name the handles; and
// the reader checks a sender handle against the app's resolver, never the
// server's word.
import {describe, it, expect, beforeEach, afterEach} from 'vitest';
import {writable, type Readable} from 'svelte/store';
import {
	createMissivRegistration,
	MissivAPIError,
	openConversationList,
	openMessage,
	openOneConversation,
	handleTimeline,
	type Account,
	type HandleResolver,
} from '@missiv/client';
import type {NewMessageNotification, PushNotifier} from '@missiv/server';
import {pairwiseKeyID, signMessage, type Address, type MessageToSend} from '@missiv/common';
import {keySetRef} from 'delegated-identity';
import {
	accountOf,
	APP_ORIGIN,
	conversationIDOf,
	createHarness,
	createUser,
	DOMAIN,
	NAMESPACE,
	until,
	type Harness,
	type TestUser,
} from './setup.js';

let h: Harness;
let A: TestUser;
let B: TestUser;
let C: TestUser;
let notified: NewMessageNotification[];

const as = (user: TestUser, handle: string) => ({account: user.address, handle});

beforeEach(async () => {
	notified = [];
	const notifier: PushNotifier = {
		async notify(notification) {
			notified.push(notification);
		},
	};
	h = createHarness({}, {notifier});
	[A, B, C] = await Promise.all([createUser(), createUser(), createUser()]);
	await h.registerAll([A, B, C]);
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function refusal(call: Promise<unknown>) {
	const error = await call.then(
		() => undefined,
		(e) => e,
	);
	expect(error).toBeInstanceOf(MissivAPIError);
	return error as MissivAPIError;
}

/** `user`'s reading of a message: its text, or its error, and its sender handle's status. */
async function read(user: TestUser, message: Parameters<typeof openMessage>[0], handles?: HandleResolver) {
	const opened = await openMessage(
		message,
		{address: user.address, domain: DOMAIN, keySet: user.keySet},
		h.api,
		undefined,
		handles,
	);
	return {
		content: opened.content,
		error: opened.error?.code,
		handle: opened.content ? opened.senderHandleStatus : undefined,
	};
}

describe('one thread per pair of members', () => {
	it("keeps each empire's conversations apart: its own inbox, its own requests, encrypted to the account's keys", async () => {
		await h.send({from: A, fromHandle: 'e1', to: B, toHandle: 'e1', content: 'from A1', scheme: 'pairwise-v1'});
		await h.send({from: A, fromHandle: 'e2', to: B, toHandle: 'e1', content: 'from A2', scheme: 'pairwise-v1'});
		const A1B1 = conversationIDOf([as(A, 'e1'), as(B, 'e1')]);
		const A2B1 = conversationIDOf([as(A, 'e2'), as(B, 'e1')]);
		expect(A1B1).not.toBe(A2B1);

		// B's empire e1 has two requests; A's empires one thread each
		expect((await h.unaccepted(B, {handle: 'e1'})).map((c) => c.conversationID).sort()).toEqual([A1B1, A2B1].sort());
		expect((await h.conversations(A, undefined, {handle: 'e1'})).map((c) => c.conversationID)).toEqual([A1B1]);
		expect((await h.conversations(A, undefined, {handle: 'e2'})).map((c) => c.conversationID)).toEqual([A2B1]);
		expect(await h.conversations(B, undefined, {handle: 'e2'})).toEqual([]);

		// each message names its sender's handle, and reads for its members
		const [message] = await h.messages(B, A1B1);
		expect([message.sender, message.senderHandle]).toEqual([A.address, 'e1']);
		expect(await read(B, message)).toEqual({content: 'from A1', error: undefined, handle: 'unchecked'});
		expect((await read(A, message)).content).toBe('from A1');

		// accepting one empire's row accepts only it
		await h.accept(B, A1B1, {handle: 'e1'});
		expect((await h.accepted(B)).map((c) => [c.conversationID, c.handle])).toEqual([[A1B1, 'e1']]);
		// pushed to B's account, naming both handles
		await wait(20);
		expect(notified.map((n) => [n.recipient, n.senderHandle, n.recipientHandle])).toEqual([
			[B.address, 'e1', 'e1'],
			[B.address, 'e2', 'e1'],
		]);
	});

	it('refuses a message whose sender handle is not a member of its conversation, and a member signing as another', async () => {
		const message = await h.compose({from: A, fromHandle: 'e1', to: B, toHandle: 'e1'});
		const {signature: _, ...rest} = {...message, senderHandle: 'e3'} as MessageToSend;
		const moved = {...rest, signature: await signMessage(rest, A.keySet.signing.privateKey)} as MessageToSend;
		expect((await refusal(h.sendMessage(A, moved))).status).toBe(403);
		// the handle is signed: changed after signing, it no longer verifies
		expect((await refusal(h.sendMessage(A, {...message, senderHandle: 'e2'} as MessageToSend))).status).toBe(403);
		// a status change names a member of the conversation
		const A1B1 = conversationIDOf([as(A, 'e1'), as(B, 'e1')]);
		await h.sendMessage(A, message);
		await expect(h.accept(B, A1B1, {handle: 'e2'})).rejects.toMatchObject({status: 403});
		await expect(h.markRead(C, A1B1, 1)).rejects.toMatchObject({status: 403});
	});
});

describe('two empires of one account', () => {
	it('talk: encrypted to the account itself, accepted and unread for the recipient empire, never pushed', async () => {
		const {message} = await h.send({
			from: A,
			fromHandle: 'e1',
			to: A,
			toHandle: 'e2',
			content: 'to my other empire',
			scheme: 'pairwise-v1',
		});
		const ref = await keySetRef(A.keySet);
		expect(message.keyID).toBe(pairwiseKeyID(ref, ref));
		const A1A2 = conversationIDOf([as(A, 'e1'), as(A, 'e2')]);
		const rows = await h.conversations(A);
		expect(rows.map((c) => [c.conversationID, c.handle, c.status, c.lastSeq, c.lastReadSeq]).sort()).toEqual([
			[A1A2, 'e1', 'accepted', 1, 1],
			[A1A2, 'e2', 'accepted', 1, 0],
		]);
		const [stored] = await h.messages(A, A1A2);
		expect((await read(A, stored)).content).toBe('to my other empire');
		await wait(20);
		expect(notified).toEqual([]);
		// read by e2: its read receipt in e1's row
		await h.markRead(A, A1A2, 1, {handle: 'e2'});
		const after = await h.conversations(A, undefined, {handle: 'e1'});
		expect(after.map((c) => c.otherReadSeq)).toEqual([1]);
		// the same member twice is no conversation
		expect(() => conversationIDOf([as(A, 'e1'), as(A, 'e1')])).toThrow();
	});
});

describe('blocks', () => {
	it('a rejection blocks the other member; an account block every handle of it; unblock without a handle lifts both', async () => {
		await h.send({from: A, fromHandle: 'e1', to: B, toHandle: 'e1', content: 'first'});
		const A1B1 = conversationIDOf([as(A, 'e1'), as(B, 'e1')]);
		const A2B1 = conversationIDOf([as(A, 'e2'), as(B, 'e1')]);
		await h.reject(B, A1B1, {handle: 'e1'});
		await h.send({from: A, fromHandle: 'e1', to: B, toHandle: 'e1', content: 'hidden'});
		await h.send({from: A, fromHandle: 'e2', to: B, toHandle: 'e1', content: 'from another empire'});
		expect(await h.contents(B, A1B1)).toEqual(['first']);
		expect(await h.contents(B, A2B1)).toEqual(['from another empire']);

		await h.block(B, A);
		await h.send({from: A, fromHandle: 'e2', to: B, toHandle: 'e1', content: 'hidden too'});
		expect(await h.contents(B, A2B1)).toEqual(['from another empire']);
		// the sender is not told
		expect(await h.contents(A, A2B1)).toEqual(['from another empire', 'hidden too']);
		await expect(h.block(B, B)).rejects.toMatchObject({status: 400});

		await h.unblock(B, A);
		await h.send({from: A, fromHandle: 'e1', to: B, toHandle: 'e1', content: 'seen'});
		await h.send({from: A, fromHandle: 'e2', to: B, toHandle: 'e1', content: 'seen too'});
		expect(await h.contents(B, A1B1)).toEqual(['first', 'seen']);
		expect(await h.contents(B, A2B1)).toEqual(['from another empire', 'seen too']);
	});
});

describe("the app's handle resolver", () => {
	it('marks a sender handle its account did not hold when the message was stored', async () => {
		// empire x: A's, then C's from `transfer` on (the app's truth, from its chain)
		const before = await h.send({from: A, fromHandle: 'x', to: B, toHandle: 'b', content: 'as x'});
		await wait(5);
		const transfer = Date.now();
		await wait(5);
		const after = await h.send({from: A, fromHandle: 'x', to: B, toHandle: 'b', content: 'x is not mine any more'});
		const fromC = await h.send({from: C, fromHandle: 'x', to: B, toHandle: 'b', content: 'x is mine now'});
		const handles: HandleResolver = {
			async holdings(handle) {
				return {
					holdings:
						handle === 'x'
							? [
									{account: A.address as Address, until: transfer},
									{account: C.address as Address, from: transfer},
								]
							: [],
				};
			},
		};
		const [stored] = await h.messages(B, before.message.conversationID);
		const storedAfter = (await h.messages(B, after.message.conversationID))[1];
		const [storedFromC] = await h.messages(B, fromC.message.conversationID);
		expect((await read(B, stored, handles)).handle).toBe('held');
		expect((await read(B, storedAfter, handles)).handle).toBe('not-held');
		expect((await read(B, storedFromC, handles)).handle).toBe('held');
		// the transfer started a new thread: C's and A's are two conversations with empire x
		expect(fromC.message.conversationID).not.toBe(before.message.conversationID);
		// B's view of empire x: both threads merged, the transfer marked where it happened
		const timeline = handleTimeline({
			handle: 'x',
			threads: [
				{account: A.address, messages: await h.messages(B, before.message.conversationID)},
				{account: C.address, messages: await h.messages(B, fromC.message.conversationID)},
			],
			holdings: (await handles.holdings('x', {domain: DOMAIN, namespace: NAMESPACE})).holdings,
		});
		expect(
			timeline.map((entry) => (entry.type === 'message' ? entry.message.content : `${entry.from} -> ${entry.to}`)),
		).toEqual(['as x', `${A.address} -> ${C.address}`, 'x is not mine any more', 'x is mine now']);
	});
});

describe('a resolver that lags (its knownUntil, task handle-resolver-known-until)', () => {
	it('leaves a message stored after knownUntil pending, and judges it once opened again after the resolver advanced', async () => {
		// empire x has just moved from A to C; the app's indexer has not seen it yet
		const fromC = await h.send({from: C, fromHandle: 'x', to: B, toHandle: 'b', content: 'x is mine now'});
		const [stored] = await h.messages(B, fromC.message.conversationID);
		let knowledge = {holdings: [{account: A.address as Address}], knownUntil: stored.serverTimestamp - 1};
		const handles: HandleResolver = {holdings: async () => knowledge};
		const first = await read(B, stored, handles);
		expect([first.content, first.handle]).toEqual(['x is mine now', 'pending']);
		knowledge = {
			holdings: [
				{account: A.address as Address, until: stored.serverTimestamp - 1},
				{account: C.address as Address, from: stored.serverTimestamp - 1},
			] as {account: Address; from?: number; until?: number}[],
			knownUntil: stored.serverTimestamp + 1000,
		};
		expect((await read(B, stored, handles)).handle).toBe('held');
	});
});

describe('the stores, one empire at a time', () => {
	afterEach(() => h.close());

	function registrationOf(account: Readable<Account>, url: string) {
		return createMissivRegistration({
			endpoint: url,
			domain: DOMAIN,
			appOrigin: APP_ORIGIN,
			account,
			fetch: globalThis.fetch,
		});
	}

	it("a conversation store is one pair of members; a list store keeps one empire's rows", async () => {
		const url = await h.listen();
		const registration = registrationOf(writable<Account>(accountOf(A)), url);
		const thread = openOneConversation({
			registration,
			endpoint: url,
			domain: DOMAIN,
			namespace: NAMESPACE,
			handle: 'e2',
			otherUser: {address: A.address, handle: 'e1'},
			retryDelayMs: 10,
		});
		const list = openConversationList({
			registration,
			endpoint: url,
			domain: DOMAIN,
			namespace: NAMESPACE,
			handle: 'e2',
			retryDelayMs: 10,
		});
		const stops = [thread.subscribe(() => {}), list.subscribe(() => {})];
		await until(thread, (c) => c.step === 'Fetched' && !!c.otherUser.keySet);
		await until(list, (l) => l.step === 'Fetched');

		// a thread of B with A's e2 (another conversation) stays out of both
		await h.send({from: B, to: A, toHandle: 'e2', content: 'from B'});
		await thread.sendMessage('from e2 to e1');
		const state = await until(thread, (c) => c.step === 'Fetched' && c.messages.length === 1);
		expect(state.step === 'Fetched' && state.messages.map((m) => [m.senderHandle, m.content])).toEqual([
			['e2', 'from e2 to e1'],
		]);
		const listed = await until(list, (l) => l.step === 'Fetched' && l.conversations.length === 2);
		expect(listed.step === 'Fetched' && listed.conversations.every((c) => c.handle === 'e2')).toBe(true);
		const A1A2 = conversationIDOf([as(A, 'e1'), as(A, 'e2')]);
		expect((await h.conversations(A, undefined, {handle: 'e1'})).map((c) => [c.conversationID, c.lastReadSeq])).toEqual(
			[[A1A2, 0]],
		);
		for (const stop of stops) stop();
	});

	it('a conversation store checks its pending messages again when the resolver advances', async () => {
		const url = await h.listen();
		// B's view of empire x (held by C since just now, which the resolver has not seen yet)
		await h.send({from: C, fromHandle: 'x', to: B, toHandle: 'b', content: 'x is mine now'});
		let knowledge: {holdings: {account: Address; from?: number; until?: number}[]; knownUntil?: number} = {
			holdings: [{account: A.address as Address}],
			knownUntil: 0,
		};
		const listeners = new Set<() => void>();
		const handles: HandleResolver = {
			holdings: async () => knowledge,
			onAdvance(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const thread = openOneConversation({
			registration: registrationOf(writable<Account>(accountOf(B)), url),
			endpoint: url,
			domain: DOMAIN,
			namespace: NAMESPACE,
			handle: 'b',
			otherUser: {address: C.address, handle: 'x'},
			handles,
			retryDelayMs: 10,
		});
		const stop = thread.subscribe(() => {});
		const pending = await until(thread, (c) => c.step === 'Fetched' && c.messages.length === 1);
		expect(
			pending.step === 'Fetched' && pending.messages[0].content !== undefined && pending.messages[0].senderHandleStatus,
		).toBe('pending');
		knowledge = {
			holdings: [
				{account: A.address as Address, until: 1},
				{account: C.address as Address, from: 1},
			],
			knownUntil: Date.now() + 60_000,
		};
		for (const listener of listeners) listener();
		const judged = await until(
			thread,
			(c) => c.step === 'Fetched' && !c.messages[0].error && c.messages[0].senderHandleStatus === 'held',
		);
		expect(judged.step).toBe('Fetched');
		stop();
		expect(listeners.size).toBe(0);
	});

	it('checks again a message whose opening raced an advance of the resolver', async () => {
		const url = await h.listen();
		await h.send({from: C, fromHandle: 'x', to: B, toHandle: 'b', content: 'x is mine now'});
		const stale = {holdings: [{account: A.address as Address}], knownUntil: 0};
		const fresh = {
			holdings: [
				{account: A.address as Address, until: 1},
				{account: C.address as Address, from: 1},
			],
			knownUntil: Date.now() + 60_000,
		};
		let advanced = false;
		const listeners = new Set<() => void>();
		const handles: HandleResolver = {
			// the first answer is the stale one, given after the resolver already advanced
			async holdings() {
				if (!advanced) {
					advanced = true;
					for (const listener of listeners) listener();
					return stale;
				}
				return fresh;
			},
			onAdvance(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const thread = openOneConversation({
			registration: registrationOf(writable<Account>(accountOf(B)), url),
			endpoint: url,
			domain: DOMAIN,
			namespace: NAMESPACE,
			handle: 'b',
			otherUser: {address: C.address, handle: 'x'},
			handles,
			retryDelayMs: 10,
		});
		const stop = thread.subscribe(() => {});
		await until(
			thread,
			(c) =>
				c.step === 'Fetched' &&
				c.messages.length === 1 &&
				!c.messages[0].error &&
				c.messages[0].senderHandleStatus === 'held',
		);
		stop();
	});
});
