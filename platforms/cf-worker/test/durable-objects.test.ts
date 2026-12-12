// What Cloudflare's Durable Object stores do beyond the store contract
// (`store-contract.test.ts`): the inbox updates retried by alarm, the blocks
// propagated by the blocker's Inbox, and the live sockets held (hibernatable) by
// each user's Inbox object, behind the Worker's `GET /api/inbox/ws`. Failures
// are injected through the objects' seams (`inboxOf`, `conversationOf`), with
// `runInDurableObject` on the live instance.
import {env, runDurableObjectAlarm, runInDurableObject, SELF} from 'cloudflare:test';
import {describe, it, expect, beforeAll} from 'vitest';
import {
	conversationIDOf,
	inboxConversationKey,
	newULID,
	toMember,
	INBOX_CLOSE_SESSION_EXPIRED,
	HEARTBEAT_PING,
	HEARTBEAT_PONG,
	type Address,
	type InboxServerFrame,
	type Member,
	type MessageToSend,
} from '@missiv/common';
import {migrate, signSessionToken} from '@missiv/server';
import {deriveKeySet, keySetRef, signRequest} from 'delegated-identity';
import {signRoomMessage, type RoomServerFrame} from '@missiv/common';
import {RemoteD1} from 'remote-sql-d1';
import {
	conversationObject,
	createCloudflareStores,
	inboxObject,
	ServerObjectConversation,
	ServerObjectInbox,
} from '../src/stores/index.js';
import {isLiveSocket, LIVENESS_MS} from '../src/stores/inbox.js';
import {ServerObjectRoomSQL} from '../src/worker.js';
import type {CloudflareWorkerEnv} from '../src/env.js';

const DOMAIN = 'objects.test';
const SECRET = 'test-session-secret';
const SIGNATURE = `0x${'11'.repeat(64)}` as `0x${string}`;
const KEY_REF = `0x${'33'.repeat(32)}` as `0x${string}`;
const cfEnv = env as CloudflareWorkerEnv;

let counter = 0;
/** A distinct lowercase address. */
function address(): Address {
	counter++;
	return `0x${counter.toString(16).padStart(8, '0')}${'cd'.repeat(16)}` as Address;
}

/** A member (ADR-0008): an account alone is the member with no handle. */
type Who = Address | Member;
const m = (who: Who): Member => toMember(who);

function scope(a: Who, b: Who, namespace = 'ns') {
	return {domain: DOMAIN, namespace, conversationID: conversationIDOf([a, b])};
}

/** The account's only row of a conversation. */
async function rowOf(stores: ReturnType<typeof createCloudflareStores>, user: Address, key: ReturnType<typeof scope>) {
	return (await stores.inbox.getConversations(user, key))[0];
}

function messageOf(from: Who, to: Who, namespace = 'ns', content = 'hello'): MessageToSend {
	return {
		...scope(from, to, namespace),
		messageID: newULID(),
		sender: m(from).account,
		senderHandle: m(from).handle,
		senderKeyRef: KEY_REF,
		scheme: 'clear',
		keyID: null,
		content,
		signature: SIGNATURE,
	};
}

function setup() {
	const stores = createCloudflareStores(cfEnv, new Map());
	let now = Date.now();
	async function send(from: Who, to: Who, namespace = 'ns', content = 'hello') {
		const message = messageOf(from, to, namespace, content);
		const result = await stores.conversations.append(message, {sender: m(from), recipient: m(to)}, ++now);
		if (result.status !== 'appended') {
			throw new Error(`not appended: ${result.status}`);
		}
		return result;
	}
	async function rows(user: Address, namespace = 'ns') {
		const page = await stores.inbox.listConversations(user, {domain: DOMAIN, namespace}, {limit: 100});
		return page.conversations.map((c) => [c.lastSeq, c.lastReadSeq, c.status]);
	}
	return {stores, send, rows};
}

/** The socket a user's client opens on the Worker, its session token at the upgrade, and what arrives on it. */
async function openInbox(user: Address, exp = Date.now() + 60 * 60 * 1000) {
	const token = signSessionToken({account: user, domain: DOMAIN, keyRef: KEY_REF, exp}, SECRET);
	const response = await SELF.fetch('https://missiv.test/api/inbox/ws', {
		headers: {Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `missiv-inbox, ${token}`},
	});
	expect(response.status).toBe(101);
	expect(response.headers.get('Sec-WebSocket-Protocol')).toBe('missiv-inbox');
	const ws = response.webSocket!;
	ws.accept();
	const frames: InboxServerFrame[] = [];
	/** every frame as it arrived, the heartbeat's `pong` included */
	const texts: string[] = [];
	let closed: {code: number; reason: string} | undefined;
	ws.addEventListener('message', (event) => {
		texts.push(event.data as string);
		if (event.data !== HEARTBEAT_PONG) {
			frames.push(JSON.parse(event.data as string));
		}
	});
	ws.addEventListener('close', (event) => {
		closed = {code: event.code, reason: event.reason};
	});
	return {
		ws,
		frames,
		texts,
		closed: () => closed,
		/** wait until `test` holds of what arrived (2 s at most) */
		async until(test: () => boolean) {
			for (let i = 0; i < 200 && !test(); i++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(test()).toBe(true);
		},
	};
}

/** Make a Conversation object's calls to `user`'s Inbox fail while `failing()` holds. */
async function failInboxOf(key: ReturnType<typeof scope>, user: Address, failing: () => boolean) {
	await runInDurableObject(conversationObject(cfEnv, key), (instance: ServerObjectConversation) => {
		const target = instance as unknown as {inboxOf(domain: string, user: Address): unknown};
		const real = target.inboxOf.bind(instance);
		target.inboxOf = (domain: string, member: Address) => {
			const inbox = real(domain, member) as {apply: (...args: unknown[]) => Promise<unknown>};
			if (member !== user) {
				return inbox;
			}
			return new Proxy(inbox, {
				get(stub, property) {
					if (property === 'apply' && failing()) {
						return async () => {
							throw new Error('injected: the Inbox object is unreachable');
						};
					}
					return Reflect.get(stub, property);
				},
			});
		};
	});
}

async function alarmOf(stub: DurableObjectStub) {
	return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

beforeAll(async () => {
	await migrate(new RemoteD1(cfEnv.DB));
});

describe('inbox updates', () => {
	it('retries a failed inbox update by alarm until it is acknowledged; a repeated or reordered one changes nothing', async () => {
		const {stores, send, rows} = setup();
		const [a, b] = [address(), address()];
		const key = scope(a, b);
		let failing = true;
		await failInboxOf(key, b, () => failing);

		// the send succeeds; the sender's row is there, the recipient's is pending
		const first = await send(a, b);
		expect(first.message.seq).toBe(1);
		expect(await rows(a)).toEqual([[1, 1, 'accepted']]);
		expect(await rows(b)).toEqual([]);
		const conversation = conversationObject(cfEnv, key);
		expect(await alarmOf(conversation)).not.toBeNull();

		// still unreachable: the alarm fails again and is set again
		expect(await runDurableObjectAlarm(conversation)).toBe(true);
		expect(await rows(b)).toEqual([]);
		expect(await alarmOf(conversation)).not.toBeNull();

		// reachable again: the alarm delivers, and no alarm is left
		failing = false;
		expect(await runDurableObjectAlarm(conversation)).toBe(true);
		expect(await rows(b)).toEqual([[1, 0, 'unaccepted']]);
		expect(await alarmOf(conversation)).toBeNull();

		// a repeated and a reordered update change nothing
		await send(a, b);
		expect(await rows(b)).toEqual([[2, 0, 'unaccepted']]);
		const update = {...key, user: b, handle: '', own: false};
		await stores.inbox.update({...update, seq: 1, lastMessageAt: 1});
		await stores.inbox.update({...update, seq: 2, lastMessageAt: 1});
		const [row] = (await stores.inbox.listConversations(b, {domain: DOMAIN, namespace: 'ns'}, {limit: 10}))
			.conversations;
		expect([row.lastSeq, row.lastMessageAt]).toEqual([2, first.message.serverTimestamp + 1]);
		expect(await runDurableObjectAlarm(conversation)).toBe(false);
	});

	it("delivers a member's pending older update before a newer one, so the newer one does not void it", async () => {
		const {send, rows} = setup();
		const [a, b] = [address(), address()];
		const key = scope(a, b);
		let failing = true;
		await failInboxOf(key, a, () => failing);

		// A's own update (which accepts and reads A's row) fails; B's arrives
		await send(a, b);
		expect(await rows(a)).toEqual([]);
		expect(await rows(b)).toEqual([[1, 0, 'unaccepted']]);

		// B answers once A's Inbox is reachable again, before the alarm retried A's update
		failing = false;
		await send(b, a);
		expect(await rows(a)).toEqual([[2, 1, 'accepted']]);
		const conversation = conversationObject(cfEnv, key);
		await runDurableObjectAlarm(conversation);
		expect(await rows(a)).toEqual([[2, 1, 'accepted']]);
		expect(await alarmOf(conversation)).toBeNull();
	});

	it("heals the recipient's list on the client's sync while the update is still failing", async () => {
		const {send, rows} = setup();
		const [a, b] = [address(), address()];
		const key = scope(a, b);
		let failing = true;
		await failInboxOf(key, b, () => failing);
		await send(a, b, 'ns', 'one');
		await send(a, b, 'ns', 'two');
		expect(await rows(b)).toEqual([]);

		const socket = await openInbox(b);
		socket.ws.send(JSON.stringify({type: 'sync', since: {[inboxConversationKey(key)]: 0}}));
		await socket.until(() => socket.frames.some((frame) => frame.type === 'ready'));
		const messages = socket.frames.flatMap((frame) => (frame.type === 'message' ? [frame.message.content] : []));
		expect(messages).toEqual(['one', 'two']);
		const row = socket.frames.find((frame) => frame.type === 'conversation');
		expect(row?.type === 'conversation' && [row.conversation.lastSeq, row.conversation.status]).toEqual([
			2,
			'unaccepted',
		]);
		expect(await rows(b)).toEqual([[2, 0, 'unaccepted']]);

		// the retried updates arrive later and change nothing
		failing = false;
		await runDurableObjectAlarm(conversationObject(cfEnv, key));
		expect(await rows(b)).toEqual([[2, 0, 'unaccepted']]);
		socket.ws.close(1000, 'done');
	});
});

describe('blocks', () => {
	it('a block set in one namespace stops the blocked member in every namespace of the domain, a conversation started after it included', async () => {
		const {stores, send, rows} = setup();
		const [a, b] = [address(), address()];
		await send(a, b, 'one');
		await send(a, b, 'two');
		await stores.inbox.reject(m(b), scope(a, b, 'one'), m(a), Date.now());

		for (const namespace of ['one', 'two', 'three']) {
			const after = await send(a, b, namespace, `after the block in ${namespace}`);
			expect(after.hiddenFrom).toBe(b);
			expect(after.pushTo).toEqual([]);
			const forB = await stores.conversations.listMessages(b, scope(a, b, namespace), {limit: 10});
			expect(forB.messages.map((m) => m.content)).not.toContain(`after the block in ${namespace}`);
			const forA = await stores.conversations.listMessages(a, scope(a, b, namespace), {limit: 10});
			expect(forA.messages.map((m) => m.content)).toContain(`after the block in ${namespace}`);
		}
		expect(await rows(b, 'one')).toEqual([[1, 0, 'rejected']]);
		expect(await rows(b, 'two')).toEqual([[1, 0, 'unaccepted']]);
		expect(await rows(b, 'three')).toEqual([]);

		// unblock lifts it everywhere, the conversation started during the block included
		await stores.inbox.unblock(b, DOMAIN, {account: a});
		for (const namespace of ['one', 'two', 'three']) {
			expect((await send(a, b, namespace)).hiddenFrom).toBeUndefined();
		}
	});

	it('hides a message from the blocker whose block has not reached the conversation yet, and retries the propagation by alarm', async () => {
		const {stores, send} = setup();
		const [a, b] = [address(), address()];
		await send(a, b, 'one');
		await send(a, b, 'two');
		// b's Inbox cannot reach the conversation of namespace `two`
		let failing = true;
		const inbox = inboxObject(cfEnv, DOMAIN, b);
		await runInDurableObject(inbox, (instance: ServerObjectInbox) => {
			const target = instance as unknown as {conversationOf(key: ReturnType<typeof scope>): unknown};
			const real = target.conversationOf.bind(instance);
			target.conversationOf = (key) => {
				const stub = real(key) as object;
				return key.namespace === 'two' && failing
					? new Proxy(stub, {
							get(object, property) {
								return property === 'setBlock'
									? async () => {
											throw new Error('injected: the Conversation object is unreachable');
										}
									: Reflect.get(object, property);
							},
						})
					: stub;
			};
		});
		await stores.inbox.reject(m(b), scope(a, b, 'one'), m(a), Date.now());
		expect(await alarmOf(inbox)).not.toBeNull();

		// the conversation does not know yet; b's Inbox refuses the update, so it is hidden from b
		const early = await send(a, b, 'two', 'before the propagation');
		expect(early.hiddenFrom).toBe(b);
		const forB = await stores.conversations.listMessages(b, scope(a, b, 'two'), {limit: 10});
		expect(forB.messages.map((m) => m.content)).toEqual(['hello']);

		failing = false;
		expect(await runDurableObjectAlarm(inbox)).toBe(true);
		expect(await alarmOf(inbox)).toBeNull();
		const late = await send(a, b, 'two', 'after the propagation');
		expect(late.hiddenFrom).toBe(b);
	});
});

describe('live sockets', () => {
	it("pushes a new message and its row to the recipient's and the sender's sockets", async () => {
		const {send} = setup();
		const [a, b] = [address(), address()];
		const [forA, forB] = [await openInbox(a), await openInbox(b)];
		const {message} = await send(a, b, 'ns', 'live');
		for (const socket of [forA, forB]) {
			await socket.until(() => socket.frames.some((f) => f.type === 'conversation'));
			expect(socket.frames.find((f) => f.type === 'message')).toEqual({type: 'message', message});
		}
		forA.ws.close(1000, 'done');
		forB.ws.close(1000, 'done');
	});

	it('survives hibernation: a fresh instance answers the socket from the session in its attachment', async () => {
		const {send} = setup();
		const [a, b] = [address(), address()];
		const {message} = await send(a, b, 'ns', 'before');
		const socket = await openInbox(b);
		const inbox = inboxObject(cfEnv, DOMAIN, b);
		expect(await inbox.isOnline({domain: DOMAIN, user: b})).toBe(true);
		await runInDurableObject(inbox, async (_instance, state) => {
			const [ws] = state.getWebSockets();
			expect(ws.deserializeAttachment()).toMatchObject({account: b, domain: DOMAIN});
			// what the runtime does after an eviction: a new instance, then the socket's event
			const awoken = new ServerObjectInbox(state, cfEnv);
			await awoken.webSocketMessage(
				ws,
				JSON.stringify({type: 'sync', since: {[inboxConversationKey(scope(a, b))]: 0}}),
			);
		});
		await socket.until(() => socket.frames.some((f) => f.type === 'ready'));
		expect(socket.frames.find((f) => f.type === 'message')).toEqual({type: 'message', message});
		const row = socket.frames.find((f) => f.type === 'conversation');
		expect(row?.type === 'conversation' && row.conversation.domain).toBe(DOMAIN);
		socket.ws.close(1000, 'done');
	});

	it("closes a socket with session-expired at its token's expiry, by the Inbox object's alarm", async () => {
		const b = address();
		const socket = await openInbox(b, Date.now() + 200);
		const inbox = inboxObject(cfEnv, DOMAIN, b);
		expect(await alarmOf(inbox)).not.toBeNull();
		await new Promise((resolve) => setTimeout(resolve, 250));
		await runDurableObjectAlarm(inbox);
		await socket.until(() => socket.closed() !== undefined);
		expect(socket.closed()).toEqual({code: INBOX_CLOSE_SESSION_EXPIRED, reason: 'session-expired'});
		expect(await inbox.isOnline({domain: DOMAIN, user: b})).toBe(false);
	});

	it('sends welcome first, then ignores a frame of a type it does not know and still answers a sync', async () => {
		const {send} = setup();
		const [a, b] = [address(), address()];
		const {message} = await send(a, b, 'ns', 'one');
		const socket = await openInbox(b);
		await socket.until(() => socket.frames.length > 0);
		expect(socket.frames[0]).toEqual({type: 'welcome', features: []});
		socket.ws.send(JSON.stringify({type: 'typing', conversation: inboxConversationKey(scope(a, b))}));
		socket.ws.send(JSON.stringify({type: 'sync', since: {[inboxConversationKey(scope(a, b))]: 0}}));
		await socket.until(() => socket.frames.some((f) => f.type === 'ready'));
		expect(socket.frames.find((f) => f.type === 'message')).toEqual({type: 'message', message});
		expect(socket.closed()).toBeUndefined();
		socket.ws.close(1000, 'done');
	});

	it('closes a socket that sends a frame that is not an object with a type (1008)', async () => {
		const socket = await openInbox(address());
		socket.ws.send('{"since": {}}');
		await socket.until(() => socket.closed() !== undefined);
		expect(socket.closed()?.code).toBe(1008);
	});

	it('counts a socket online only while it answered a ping (or was accepted) recently', async () => {
		const b = address();
		const socket = await openInbox(b);
		const inbox = inboxObject(cfEnv, DOMAIN, b);
		// just accepted: online
		expect(await inbox.isOnline({domain: DOMAIN, user: b})).toBe(true);
		await runInDurableObject(inbox, (instance: ServerObjectInbox) => {
			(instance as unknown as {livenessMs: number}).livenessMs = 100;
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		// silent past the window, as a client gone without a close frame: not online, though its session runs
		expect(await inbox.isOnline({domain: DOMAIN, user: b})).toBe(false);
		socket.ws.send(HEARTBEAT_PING);
		await socket.until(() => socket.texts.includes(HEARTBEAT_PONG));
		// a ping the runtime answered: online again
		expect(await inbox.isOnline({domain: DOMAIN, user: b})).toBe(true);
		socket.ws.close(1000, 'done');
	});

	it('refuses an upgrade without a valid token before any socket is opened', async () => {
		for (const protocol of ['missiv-inbox', 'missiv-inbox, not.a-token']) {
			const response = await SELF.fetch('https://missiv.test/api/inbox/ws', {
				headers: {Upgrade: 'websocket', 'Sec-WebSocket-Protocol': protocol},
			});
			expect(response.status).toBe(401);
			expect(((await response.json()) as {error: {code: string}}).error.code).toBe('unauthenticated');
		}
	});
});

describe('read receipts', () => {
	it("pushes the reader's read point to the sender's socket, and retries one that failed by alarm", async () => {
		const {stores, send} = setup();
		const [a, b] = [address(), address()];
		await send(a, b, 'ns', 'one');
		await send(a, b, 'ns', 'two');
		const forA = await openInbox(a);
		await stores.inbox.markRead(m(b), scope(a, b), 1);
		await forA.until(() => forA.frames.some((f) => f.type === 'conversation' && f.conversation.otherReadSeq === 1));

		// a's Inbox unreachable: the receipt waits, the markRead still answers
		const inboxB = inboxObject(cfEnv, DOMAIN, b);
		let failing = true;
		await runInDurableObject(inboxB, (instance: ServerObjectInbox) => {
			const target = instance as unknown as {inboxOf(domain: string, user: Address): unknown};
			const real = target.inboxOf.bind(instance);
			target.inboxOf = (domain: string, user: Address) => {
				const stub = real(domain, user) as {receiveReceipt: (...args: unknown[]) => Promise<unknown>};
				return new Proxy(stub, {
					get(object, property) {
						if (property === 'receiveReceipt' && failing) {
							return async () => {
								throw new Error('injected: the Inbox object is unreachable');
							};
						}
						return Reflect.get(object, property);
					},
				});
			};
		});
		await stores.inbox.markRead(m(b), scope(a, b), 2);
		expect((await rowOf(stores, a, scope(a, b)))?.otherReadSeq).toBe(1);
		expect(await alarmOf(inboxB)).not.toBeNull();
		failing = false;
		await runDurableObjectAlarm(inboxB);
		expect((await rowOf(stores, a, scope(a, b)))?.otherReadSeq).toBe(2);
		await forA.until(() => forA.frames.some((f) => f.type === 'conversation' && f.conversation.otherReadSeq === 2));
		forA.ws.close(1000, 'done');
	});

	it("keeps a receipt ahead of the row (its user's update still retried), and one before the row exists", async () => {
		const {stores} = setup();
		const [a, b] = [address(), address()];
		const key = scope(a, b);
		const inboxA = inboxObject(cfEnv, DOMAIN, a);
		const owner = {domain: DOMAIN, user: a};
		// no row yet: the receipt waits, and the row is made with it
		await inboxA.receiveReceipt(owner, key, '', 1);
		await stores.inbox.update({...key, user: a, handle: '', seq: 1, lastMessageAt: 10, own: true});
		expect((await rowOf(stores, a, key))?.otherReadSeq).toBe(1);
		// ahead of the row: shown at most its lastSeq, in full once the row catches up
		const before = (await rowOf(stores, a, key))!;
		await inboxA.receiveReceipt(owner, key, '', 3);
		const ahead = (await rowOf(stores, a, key))!;
		expect([ahead.otherReadSeq, ahead.version]).toEqual([1, before.version]);
		await stores.inbox.update({...key, user: a, handle: '', seq: 3, lastMessageAt: 30, own: true});
		expect((await rowOf(stores, a, key))?.otherReadSeq).toBe(3);
	});

	it('drops the pending receipts of a user who stops sharing them', async () => {
		const {stores, send} = setup();
		const [a, b] = [address(), address()];
		await send(a, b);
		const inboxB = inboxObject(cfEnv, DOMAIN, b);
		await runInDurableObject(inboxB, (instance: ServerObjectInbox) => {
			const target = instance as unknown as {inboxOf(domain: string, user: Address): unknown};
			target.inboxOf = () => ({
				receiveReceipt: async () => {
					throw new Error('injected: the Inbox object is unreachable');
				},
			});
		});
		await stores.inbox.markRead(m(b), scope(a, b), 1);
		await stores.inbox.setSettings(b, DOMAIN, {readReceipts: false});
		const pending = await runInDurableObject(inboxB, (_instance, state) =>
			state.storage.sql.exec(`SELECT COUNT(*) AS n FROM receipts WHERE seq > sentSeq`).one(),
		);
		expect(pending).toEqual({n: 0});
		expect((await rowOf(stores, a, scope(a, b)))?.otherReadSeq).toBe(0);
	});
});

describe('member handles (ADR-0008)', () => {
	it('between two handles of one account: both rows in its one Inbox object, on its socket, the receipt applied there', async () => {
		const {stores, send} = setup();
		const a = address();
		const [a1, a2] = [
			{account: a, handle: 'e1'},
			{account: a, handle: 'e2'},
		];
		const socket = await openInbox(a);
		const result = await send(a1, a2, 'ns', 'to myself');
		expect(result.pushTo).toEqual([]);
		await socket.until(
			() =>
				new Set(socket.frames.flatMap((f) => (f.type === 'conversation' ? [f.conversation.handle] : []))).size === 2,
		);
		const rows = await stores.inbox.getConversations(a, scope(a1, a2));
		expect(rows.map((row) => [row.handle, row.status, row.lastReadSeq])).toEqual([
			['e1', 'accepted', 1],
			['e2', 'accepted', 0],
		]);
		await stores.inbox.markRead(a2, scope(a1, a2), 1);
		const after = await stores.inbox.getConversations(a, scope(a1, a2));
		expect(after.map((row) => [row.handle, row.otherReadSeq])).toEqual([
			['e1', 1],
			['e2', 0],
		]);
		// nothing left to retry
		expect(await alarmOf(inboxObject(cfEnv, DOMAIN, a))).not.toBeNull(); // the socket's expiry
		const pending = await runInDurableObject(inboxObject(cfEnv, DOMAIN, a), (_instance, state) =>
			state.storage.sql.exec(`SELECT COUNT(*) AS n FROM receipts WHERE seq > sentSeq`).one(),
		);
		expect(pending).toEqual({n: 0});
		socket.ws.close(1000, 'done');
	});

	it('propagates an account block to every conversation shared with the account, a member block to that member only', async () => {
		const {stores, send} = setup();
		const [a, b] = [address(), address()];
		const [a1, a2, b1] = [
			{account: a, handle: 'e1'},
			{account: a, handle: 'e2'},
			{account: b, handle: 'e1'},
		];
		await send(a1, b1);
		await send(a2, b1);
		await stores.inbox.reject(b1, scope(a1, b1), a1, Date.now());
		expect((await send(a1, b1, 'ns', 'blocked')).hiddenFrom).toBe(b);
		expect((await send(a2, b1, 'ns', 'not blocked')).hiddenFrom).toBeUndefined();
		await stores.inbox.block(b, DOMAIN, {account: a}, Date.now());
		expect((await send(a2, b1, 'ns', 'blocked now')).hiddenFrom).toBe(b);
		// each Conversation object holds the state: no update was refused by b's Inbox for it
		for (const key of [scope(a1, b1), scope(a2, b1)]) {
			const copy = await runInDurableObject(conversationObject(cfEnv, key), (_instance, state) =>
				state.storage.sql.exec(`SELECT blocking FROM blocks WHERE blocker = ?`, b).one(),
			);
			expect(copy).toEqual({blocking: 1});
		}
		await stores.inbox.unblock(b, DOMAIN, {account: a});
		expect((await send(a1, b1, 'ns', 'seen')).hiddenFrom).toBeUndefined();
		expect((await send(a2, b1, 'ns', 'seen')).hiddenFrom).toBeUndefined();
	});
});

describe('isLiveSocket', () => {
	const now = 1_000_000_000;
	it('is live while the session runs and a ping or the acceptance is within the window', () => {
		const exp = now + 60_000;
		expect(LIVENESS_MS).toBe(90_000);
		expect(isLiveSocket({exp, acceptedAt: now - 1000}, now)).toBe(true);
		expect(isLiveSocket({exp, acceptedAt: now - LIVENESS_MS}, now)).toBe(false);
		expect(isLiveSocket({exp, acceptedAt: now - 10 * LIVENESS_MS, lastPingAt: now - 1000}, now)).toBe(true);
		// accepted before the acceptance was recorded: live from its first answered ping only
		expect(isLiveSocket({exp}, now)).toBe(false);
		expect(isLiveSocket({exp, lastPingAt: now - 1000}, now)).toBe(true);
		// an expired session is never live
		expect(isLiveSocket({exp: now, acceptedAt: now, lastPingAt: now}, now)).toBe(false);
	});
});

describe('the heartbeat', () => {
	/** what a Durable Object's runtime answers on its own (`setWebSocketAutoResponse`) */
	async function autoResponseOf(stub: DurableObjectStub) {
		return runInDurableObject(stub, (_instance, state) => {
			const pair = state.getWebSocketAutoResponse();
			return pair && {request: pair.request, response: pair.response};
		});
	}

	it("is answered by the Inbox object's auto-response, which the socket's ping gets", async () => {
		const b = address();
		const socket = await openInbox(b);
		const inbox = inboxObject(cfEnv, DOMAIN, b);
		expect(await autoResponseOf(inbox)).toEqual({request: HEARTBEAT_PING, response: HEARTBEAT_PONG});
		socket.ws.send(HEARTBEAT_PING);
		await socket.until(() => socket.texts.includes(HEARTBEAT_PONG));
		// a ping is not a sync: the socket stays open
		expect(socket.closed()).toBeUndefined();
		socket.ws.close(1000, 'done');
	});

	it("is answered by the Room object's auto-response, which a room socket's ping gets", async () => {
		const name = `@${DOMAIN}`;
		const room = cfEnv.ROOMS.get(cfEnv.ROOMS.idFromName(name));
		// the Room object's own upgrade, the Worker's routes aside
		const response = await room.fetch(`https://missiv.test/api/public/room/${name}/ws`, {
			headers: {Upgrade: 'websocket'},
		});
		expect(response.status).toBe(101);
		const ws = response.webSocket!;
		ws.accept();
		const texts: string[] = [];
		ws.addEventListener('message', (event) => {
			texts.push(event.data as string);
		});
		expect(await autoResponseOf(room)).toEqual({request: HEARTBEAT_PING, response: HEARTBEAT_PONG});
		ws.send(HEARTBEAT_PING);
		for (let i = 0; i < 200 && !texts.includes(HEARTBEAT_PONG); i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(texts).toContain(HEARTBEAT_PONG);
		ws.close(1000, 'done');
	});
});

describe('the public room', () => {
	it('opens a room socket through the Worker, past the CORS middleware', async () => {
		// what a browser does: the room's upgrade through the Worker's routes (it answered 500,
		// observation `cf-worker-room-upgrade-500-on-wrangler-dev`, CORS rebuilding the 101)
		const response = await SELF.fetch(`https://missiv.test/api/public/room/@${DOMAIN}/ws`, {
			headers: {Upgrade: 'websocket', Origin: 'https://app.example'},
		});
		expect(response.status).toBe(101);
		const ws = response.webSocket!;
		ws.accept();
		ws.close(1000, 'done');
	});

	it('relays a signed message through the Worker and keeps it in the room object, for the next socket (ADR-0009)', async () => {
		const room = `@signed.${DOMAIN}`;
		const keySet = deriveKeySet(`0x${'5a'.repeat(32)}`);
		const publicKeySet = {
			signing: {publicKey: keySet.signing.publicKey},
			encryption: {publicKey: keySet.encryption.publicKey},
		};
		const keyRef = await keySetRef(publicKeySet);
		const user = address();
		const {keys} = createCloudflareStores(cfEnv, new Map());
		await keys.register(user, keyRef, Date.now(), {
			type: 'register',
			domain: `signed.${DOMAIN}`,
			appOrigin: `https://signed.${DOMAIN}`,
			address: user,
			keySet: publicKeySet,
			ownershipSignature: SIGNATURE,
		});
		const open = async () => {
			const response = await SELF.fetch(`https://missiv.test/api/public/room/${room}/ws`, {
				headers: {Upgrade: 'websocket'},
			});
			expect(response.status).toBe(101);
			const ws = response.webSocket!;
			const frames: RoomServerFrame[] = [];
			ws.addEventListener('message', (event) => frames.push(JSON.parse(event.data as string)));
			ws.accept();
			const until = async (test: () => boolean) => {
				for (let i = 0; i < 200 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
				expect(test()).toBe(true);
			};
			return {ws, frames, until};
		};
		const writer = await open();
		await writer.until(() => writer.frames.some((f) => f.type === 'challenge'));
		const challenge = writer.frames.find((f) => f.type === 'challenge');
		const signature = await signRequest(
			{
				serverOrigin: 'https://missiv.test',
				method: 'GET',
				path: `/api/public/room/${room}/ws`,
				body: challenge?.type === 'challenge' ? challenge.challenge : '',
			},
			keySet.signing.privateKey,
		);
		writer.ws.send(JSON.stringify({type: 'login', address: user, signature}));
		await writer.until(() => writer.frames.some((f) => f.type === 'joined'));
		await new Promise((resolve) => setTimeout(resolve, 10)); // the login's rate-limit tick
		const message = {
			domain: `signed.${DOMAIN}`,
			room,
			messageID: newULID(),
			sender: user,
			senderHandle: '',
			senderKeyRef: keyRef,
			content: 'kept in the room',
		};
		writer.ws.send(
			JSON.stringify({
				type: 'message',
				message: {...message, signature: await signRoomMessage(message, keySet.signing.privateKey)},
			}),
		);
		await writer.until(() => writer.frames.some((f) => f.type === 'message'));
		const reader = await open();
		await reader.until(() => reader.frames.some((f) => f.type === 'history'));
		const page = reader.frames.find((f) => f.type === 'history');
		expect(page?.type === 'history' && page.messages.map((m) => [m.seq, m.content])).toEqual([[1, 'kept in the room']]);
		writer.ws.close(1000, 'done');
		reader.ws.close(1000, 'done');
	});
});

describe('a gated room (ADR-0009)', () => {
	// a conquest-sized authorization: chain, contract, a selector, a faction word, (address), (handle), the result
	const authorization = `999:0x${'22'.repeat(20)}:0x12345678${'00'.repeat(31)}07${'00'.repeat(12)}(address)(handle):0x${'00'.repeat(31)}01`;
	const room = `@gated.${DOMAIN}!${authorization}`;
	const HANDLE = 'ab'.repeat(32);

	async function openGated() {
		const response = await SELF.fetch(`https://missiv.test/api/public/room/${encodeURIComponent(room)}/ws`, {
			headers: {Upgrade: 'websocket'},
		});
		expect(response.status).toBe(101);
		const ws = response.webSocket!;
		const frames: RoomServerFrame[] = [];
		ws.addEventListener('message', (event) => frames.push(JSON.parse(event.data as string)));
		ws.accept();
		const until = async (test: () => boolean) => {
			for (let i = 0; i < 200 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			expect(test()).toBe(true);
		};
		return {ws, frames, until};
	}

	it('holds a socket of a long gated room name (the attachment keeps the session only), and refuses a login it cannot check', async () => {
		const socket = await openGated();
		await socket.until(() => socket.frames.some((f) => f.type === 'challenge'));
		// nothing else before an admission
		expect(socket.frames.map((f) => f.type)).toEqual(['challenge']);
		const challenge = socket.frames.find((f) => f.type === 'challenge');
		const keySet = deriveKeySet(`0x${'6b'.repeat(32)}`);
		const publicKeySet = {
			signing: {publicKey: keySet.signing.publicKey},
			encryption: {publicKey: keySet.encryption.publicKey},
		};
		const user = address();
		await createCloudflareStores(cfEnv, new Map()).keys.register(user, await keySetRef(publicKeySet), Date.now(), {
			type: 'register',
			domain: `gated.${DOMAIN}`,
			appOrigin: `https://gated.${DOMAIN}`,
			address: user,
			keySet: publicKeySet,
			ownershipSignature: SIGNATURE,
		});
		const signature = await signRequest(
			{
				serverOrigin: 'https://missiv.test',
				method: 'GET',
				path: new URL(`https://missiv.test/api/public/room/${encodeURIComponent(room)}/ws`).pathname,
				body: challenge?.type === 'challenge' ? challenge.challenge : '',
			},
			keySet.signing.privateKey,
		);
		socket.ws.send(JSON.stringify({type: 'login', address: user, handle: HANDLE, signature}));
		// chain 999 is not configured: no verdict, so no admission
		await socket.until(() => socket.frames.some((f) => f.type === 'error'));
		expect(socket.frames.find((f) => f.type === 'error')).toMatchObject({code: 'unavailable'});
		socket.ws.close(1000, 'done');
	});

	it('restores the room and its sessions in a fresh instance, whose alarm demotes a member the contract stopped admitting', async () => {
		const socket = await openGated();
		await socket.until(() => socket.frames.some((f) => f.type === 'challenge'));
		const stub = cfEnv.ROOMS.get(cfEnv.ROOMS.idFromName(room));
		const member = address();
		await runInDurableObject(stub, async (instance: ServerObjectRoomSQL, state) => {
			// an admitted member, as a login would have left it (the chain of this test is not configured)
			const [ws] = state.getWebSockets();
			const session = (instance as any).sessions.get(ws);
			Object.assign(session, {address: member, handle: HANDLE, authorized: true, admittedAt: Date.now() - 120_000});
			(instance as any).persist(ws, session);
			// what the runtime does after an eviction: a new instance, from the attachments and the room's own storage
			const awoken = new ServerObjectRoomSQL(state, cfEnv) as any;
			expect(awoken.identifier?.name).toBe(room);
			const restored = awoken.sessions.get(ws);
			expect(restored).toMatchObject({
				address: member,
				handle: HANDLE,
				authorized: true,
				authorization,
				domain: `gated.${DOMAIN}`,
			});
			awoken.admission = async () => 'refused';
			await awoken.alarm();
		});
		await socket.until(() => socket.frames.some((f) => f.type === 'quit'));
		expect(socket.frames.find((f) => f.type === 'error')).toMatchObject({code: 'forbidden'});
		socket.ws.close(1000, 'done');
	});
});

describe('the inbox version and polling', () => {
	it("answers an unchanged poll from the Inbox object's own storage, calling no Conversation object", async () => {
		const {stores, send} = setup();
		const [a, b] = [address(), address()];
		await send(a, b);
		const first = await stores.inbox.changes(b, DOMAIN, {since: 0, limit: 100});
		expect('unchanged' in first).toBe(false);
		let calls = 0;
		await runInDurableObject(inboxObject(cfEnv, DOMAIN, b), (instance: ServerObjectInbox) => {
			const target = instance as unknown as {conversationOf(key: unknown): unknown};
			target.conversationOf = () => {
				calls++;
				throw new Error('injected: no other object may be called');
			};
		});
		for (let i = 0; i < 3; i++) {
			expect(await stores.inbox.changes(b, DOMAIN, {since: first.version, limit: 100})).toEqual({
				version: first.version,
				unchanged: true,
			});
		}
		expect(calls).toBe(0);
	});

	it("serves `POST /api/inbox/changes` on a session token, and the version rides on the socket's rows", async () => {
		const {send} = setup();
		const [a, b] = [address(), address()];
		const socket = await openInbox(b);
		await send(a, b);
		const token = signSessionToken({account: b, domain: DOMAIN, keyRef: KEY_REF, exp: Date.now() + 60_000}, SECRET);
		const poll = async (since: number) => {
			const response = await SELF.fetch('https://missiv.test/api/inbox/changes', {
				method: 'POST',
				headers: {'content-type': 'application/json', Authorization: `Bearer ${token}`},
				body: JSON.stringify({type: 'inboxChanges', domain: DOMAIN, since}),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as {version: number; unchanged?: true; conversations?: {version: number}[]};
		};
		const changed = await poll(0);
		expect(changed.conversations).toHaveLength(1);
		expect(await poll(changed.version)).toEqual({version: changed.version, unchanged: true});
		await socket.until(() => socket.frames.some((frame) => frame.type === 'conversation'));
		const row = socket.frames.find((frame) => frame.type === 'conversation');
		expect(row?.type === 'conversation' && row.conversation.version).toBe(changed.version);
		socket.ws.close(1000, 'done');
	});
});
