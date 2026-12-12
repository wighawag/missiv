// The room store on fake sockets: its heartbeat (`@missiv/common`'s
// heartbeat.ts) on a fake clock, a socket whose `pong` never comes given up and
// replaced, one that answers kept; and `historyLoaded`, the newest page's
// arrival, driven frame by frame with key sets read through a fetch the test
// holds back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';
import {
	HEARTBEAT_CLOSE_TIMEOUT,
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_PING,
	HEARTBEAT_PONG,
	HEARTBEAT_TIMEOUT_MS,
	newULID,
	type RoomMessage,
	type RoomServerFrame
} from '@missiv/common';
import type { MissivRegistrationStore } from '$lib/registration/index.js';
import { openRoom, type Room, type RoomSocket } from './index.js';

type FakeSocket = RoomSocket & {
	sent: string[];
	closed?: { code?: number; reason?: string };
	emit(type: 'open' | 'close' | 'message', event?: unknown): void;
};

function fakeSockets() {
	const sockets: FakeSocket[] = [];
	function createWebSocket(): RoomSocket {
		const listeners = new Map<string, Set<(event: any) => void>>();
		const socket: FakeSocket = {
			sent: [],
			send(data) {
				socket.sent.push(data);
			},
			close(code?: number, reason?: string) {
				socket.closed = { code, reason };
			},
			addEventListener(type, listener) {
				listeners.set(type, new Set([...(listeners.get(type) ?? []), listener]));
			},
			removeEventListener(type, listener) {
				listeners.get(type)?.delete(listener);
			},
			emit(type, event = {}) {
				for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
			}
		};
		sockets.push(socket);
		return socket;
	}
	return { sockets, createWebSocket };
}

/** a room with no registered account: it connects, reads, and sends no login */
function roomOf(
	createWebSocket: () => RoomSocket,
	options: Partial<Parameters<typeof openRoom>[0]> = {}
) {
	const registration = writable({ step: 'Idle' }) as unknown as MissivRegistrationStore;
	const room = openRoom({
		url: 'ws://localhost/api/public/room/@heartbeat.test/ws',
		registration,
		createWebSocket,
		reconnectDelayMs: 1000,
		...options
	});
	let state: Room | undefined;
	const unsubscribe = room.subscribe((value) => (state = value));
	return { state: () => state!, unsubscribe };
}

describe("the room store's heartbeat", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('gives up a socket whose pong never comes, and reconnects with backoff', async () => {
		const { sockets, createWebSocket } = fakeSockets();
		const room = roomOf(createWebSocket);
		sockets[0].emit('open');
		expect(room.state().step).toBe('Connected');

		await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
		expect(sockets[0].sent).toEqual([HEARTBEAT_PING]);
		await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS - 1);
		expect(sockets[0].closed).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(sockets[0].closed?.code).toBe(HEARTBEAT_CLOSE_TIMEOUT);
		expect(room.state().step).toBe('Connecting');

		await vi.advanceTimersByTimeAsync(999);
		expect(sockets).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sockets).toHaveLength(2);
		sockets[1].emit('open');
		expect(room.state().step).toBe('Connected');
		room.unsubscribe();
	});

	it('keeps a socket that answers its pings', async () => {
		const { sockets, createWebSocket } = fakeSockets();
		const room = roomOf(createWebSocket);
		sockets[0].emit('open');
		for (let i = 1; i <= 5; i++) {
			await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
			expect(sockets[0].sent).toHaveLength(i);
			sockets[0].emit('message', { data: HEARTBEAT_PONG });
		}
		await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS);
		expect(sockets[0].closed).toBeUndefined();
		expect(sockets).toHaveLength(1);
		expect(room.state().step).toBe('Connected');
		room.unsubscribe();
		await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
		expect(sockets[0].sent).toHaveLength(5);
	});

	it('takes any frame as an answer, and follows the configured interval and timeout', async () => {
		const { sockets, createWebSocket } = fakeSockets();
		const room = roomOf(createWebSocket, { heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 2000 });
		sockets[0].emit('open');
		await vi.advanceTimersByTimeAsync(5000);
		expect(sockets[0].sent).toEqual([HEARTBEAT_PING]);
		sockets[0].emit('message', {
			data: JSON.stringify({ type: 'challenge', challenge: 'c', id: 'i' })
		});
		await vi.advanceTimersByTimeAsync(2000);
		expect(sockets[0].closed).toBeUndefined();
		await vi.advanceTimersByTimeAsync(3000 + 2000);
		expect(sockets[0].closed?.code).toBe(HEARTBEAT_CLOSE_TIMEOUT);
		room.unsubscribe();
	});
});

const DOMAIN = 'history.test';
const PUBLIC_ROOM = `@${DOMAIN}`;
const GATED_ROOM = `@${DOMAIN}!1:0x${'0'.repeat(39)}1:0x12345678(address):0x01`;
const SENDER: `0x${string}` = `0x${'a'.repeat(40)}`;
const ME: `0x${string}` = `0x${'b'.repeat(40)}`;
/** a keyRef of its own per number: a key set fetched (and held back) on its own */
const keyRef = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

/** Key sets read through a fetch the test controls: none is found (each message opens `unverified`), and a keyRef held back opens only once released. */
function keySets() {
	const held = new Map<string, Promise<void>>();
	function hold(ref: string): () => void {
		let release!: () => void;
		held.set(ref, new Promise<void>((resolve) => (release = resolve)));
		return release;
	}
	const fetch = (async (_input: unknown, init?: { body?: string }) => {
		const { keyRef: ref } = JSON.parse(init?.body ?? '{}');
		await held.get(ref);
		return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
	}) as unknown as typeof globalThis.fetch;
	return { fetch, hold };
}

function messageAt(seq: number, room: string, senderKeyRef: string): RoomMessage {
	return {
		domain: DOMAIN,
		room,
		messageID: newULID(),
		sender: SENDER,
		senderHandle: '',
		senderKeyRef,
		content: `m${seq}`,
		signature: `0x${'0'.repeat(128)}`,
		seq,
		serverTimestamp: 1000 + seq
	} as RoomMessage;
}

/** let every pending fetch and opening run */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** a room read through fake sockets, as `ME` (registered) or with no account */
function readerOf(room: string, options: { account?: boolean } = {}) {
	const { sockets, createWebSocket } = fakeSockets();
	const keys = keySets();
	const registration = writable(
		options.account ? { step: 'Registered', address: ME } : { step: 'Idle' }
	) as unknown as MissivRegistrationStore;
	const store = openRoom({
		url: `ws://localhost/api/public/room/${encodeURIComponent(room)}/ws`,
		registration,
		createWebSocket,
		fetch: keys.fetch,
		reconnectDelayMs: 5
	});
	let state: Room | undefined;
	const unsubscribe = store.subscribe((value) => (state = value));
	const connected = () => {
		const s = state!;
		if (s.step !== 'Connected') throw new Error(`not connected: ${s.step}`);
		return s;
	};
	const frame = (socket: number, f: RoomServerFrame) =>
		sockets[socket].emit('message', { data: JSON.stringify(f) });
	const seqs = () => connected().messages.map((m) => m.seq);
	return { store, sockets, keys, state: () => state!, connected, frame, seqs, unsubscribe };
}

describe("the room store's historyLoaded", () => {
	it('turns true once the newest page is opened, with its messages and its hasOlder; a live message opened first leaves it false', async () => {
		const r = readerOf(PUBLIC_ROOM);
		r.sockets[0].emit('open');
		expect(r.connected().historyLoaded).toBe(false);
		const release = r.keys.hold(keyRef(1));
		r.frame(0, {
			type: 'history',
			messages: [messageAt(1, PUBLIC_ROOM, keyRef(1)), messageAt(2, PUBLIC_ROOM, keyRef(1))],
			hasMore: true
		});
		r.frame(0, { type: 'message', message: messageAt(3, PUBLIC_ROOM, keyRef(2)) });
		// the live message is shown; the page, and its hasOlder, not yet
		await vi.waitFor(() => expect(r.seqs()).toEqual([3]));
		expect([r.connected().historyLoaded, r.connected().hasOlder]).toEqual([false, false]);
		release();
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect([r.seqs(), r.connected().hasOlder]).toEqual([[1, 2, 3], true]);
		r.unsubscribe();
	});

	it('turns true for an empty room', async () => {
		const r = readerOf(PUBLIC_ROOM);
		r.sockets[0].emit('open');
		r.frame(0, { type: 'history', messages: [], hasMore: false });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect([r.seqs(), r.connected().hasOlder]).toEqual([[], false]);
		r.unsubscribe();
	});

	it('stays true through presence, a live message and a loadOlder page; false again on a reconnection', async () => {
		const r = readerOf(PUBLIC_ROOM);
		r.sockets[0].emit('open');
		r.frame(0, {
			type: 'history',
			messages: [messageAt(5, PUBLIC_ROOM, keyRef(1)), messageAt(6, PUBLIC_ROOM, keyRef(1))],
			hasMore: true
		});
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		r.frame(0, { type: 'joined', address: SENDER, handle: '', id: 'other', publicKey: '0x00' });
		const release = r.keys.hold(keyRef(2));
		r.frame(0, { type: 'message', message: messageAt(7, PUBLIC_ROOM, keyRef(2)) });
		expect(r.connected().historyLoaded).toBe(true);
		release();
		r.store.loadOlder();
		expect(JSON.parse(r.sockets[0].sent.at(-1)!)).toEqual({ type: 'history', before: 5 });
		r.frame(0, {
			type: 'history',
			before: 5,
			messages: [messageAt(3, PUBLIC_ROOM, keyRef(1)), messageAt(4, PUBLIC_ROOM, keyRef(1))],
			hasMore: false
		});
		await vi.waitFor(() => expect(r.seqs()).toEqual([3, 4, 5, 6, 7]));
		expect([r.connected().historyLoaded, r.connected().hasOlder]).toEqual([true, false]);

		r.sockets[0].emit('close');
		expect(r.state().step).toBe('Connecting');
		await vi.waitFor(() => expect(r.sockets).toHaveLength(2));
		r.sockets[1].emit('open');
		expect([r.connected().historyLoaded, r.connected().hasOlder]).toEqual([false, false]);
		r.unsubscribe();
	});

	it('in a public room, is kept through a logout (the reader keeps reading)', async () => {
		const r = readerOf(PUBLIC_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'history', messages: [], hasMore: false });
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect(r.connected().loginStatus).toBe('LoggedIn');
		r.frame(0, { type: 'quit', address: ME, handle: '', id: 'me' });
		expect([r.connected().loginStatus, r.connected().historyLoaded]).toEqual(['LoggedOut', true]);
		r.unsubscribe();
	});

	it("in a gated room, is false until the admission's page is opened, and false again on a demotion until the next admission's", async () => {
		const r = readerOf(GATED_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		await settle();
		expect([r.connected().loginStatus, r.connected().historyLoaded]).toEqual(['LoggedOut', false]);
		// the admission: the page, then its own joined; the page still opening once logged in
		const release = r.keys.hold(keyRef(1));
		r.frame(0, {
			type: 'history',
			messages: [messageAt(1, GATED_ROOM, keyRef(1))],
			hasMore: false
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		expect([r.connected().loginStatus, r.connected().historyLoaded]).toEqual(['LoggedIn', false]);
		release();
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		// demoted: told forbidden, then its own quit
		r.frame(0, { type: 'error', error: 'no longer admitted to this room', code: 'forbidden' });
		r.frame(0, { type: 'quit', address: ME, handle: '', id: 'me' });
		expect([r.connected().loginStatus, r.connected().historyLoaded]).toEqual(['LoggedOut', false]);
		// admitted again: a new newest page
		r.frame(0, {
			type: 'history',
			messages: [messageAt(1, GATED_ROOM, keyRef(2)), messageAt(2, GATED_ROOM, keyRef(2))],
			hasMore: false
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect(r.seqs()).toEqual([1, 2]);
		r.unsubscribe();
	});

	it('follows the later of two overlapping newest pages: the earlier one, opened first, never turns it true', async () => {
		const r = readerOf(GATED_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		const releaseFirst = r.keys.hold(keyRef(1));
		const releaseSecond = r.keys.hold(keyRef(2));
		r.frame(0, { type: 'history', messages: [messageAt(1, GATED_ROOM, keyRef(1))], hasMore: true });
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		r.frame(0, { type: 'quit', address: ME, handle: '', id: 'me' });
		r.frame(0, {
			type: 'history',
			messages: [messageAt(2, GATED_ROOM, keyRef(2)), messageAt(3, GATED_ROOM, keyRef(2))],
			hasMore: false
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		releaseFirst();
		await settle();
		expect([r.seqs(), r.connected().historyLoaded]).toEqual([[], false]);
		releaseSecond();
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect([r.seqs(), r.connected().hasOlder]).toEqual([[2, 3], false]);
		r.unsubscribe();
	});

	it('ignores a loadOlder answer that comes after a demotion and a new newest page', async () => {
		const r = readerOf(GATED_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		r.frame(0, {
			type: 'history',
			messages: [messageAt(10, GATED_ROOM, keyRef(1))],
			hasMore: true
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		r.store.loadOlder();
		expect(r.connected().loadingOlder).toBe(true);
		// demoted and admitted again before the older page is answered
		r.frame(0, { type: 'quit', address: ME, handle: '', id: 'me' });
		r.frame(0, {
			type: 'history',
			messages: [messageAt(11, GATED_ROOM, keyRef(1)), messageAt(12, GATED_ROOM, keyRef(1))],
			hasMore: true
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		r.frame(0, {
			type: 'history',
			before: 10,
			messages: [messageAt(9, GATED_ROOM, keyRef(1))],
			hasMore: false
		});
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		await settle();
		expect([r.seqs(), r.connected().hasOlder, !!r.connected().loadingOlder]).toEqual([
			[11, 12],
			true,
			false
		]);
		r.unsubscribe();
	});
});

describe("the room store's historyLoaded, pages overtaken", () => {
	it('follows the later of two overlapping newest pages when the later one opens first', async () => {
		const r = readerOf(GATED_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		const releaseFirst = r.keys.hold(keyRef(1));
		r.frame(0, { type: 'history', messages: [messageAt(1, GATED_ROOM, keyRef(1))], hasMore: true });
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		r.frame(0, { type: 'quit', address: ME, handle: '', id: 'me' });
		r.frame(0, {
			type: 'history',
			messages: [messageAt(2, GATED_ROOM, keyRef(2)), messageAt(3, GATED_ROOM, keyRef(2))],
			hasMore: false
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		releaseFirst();
		await settle();
		expect([r.seqs(), r.connected().historyLoaded, r.connected().hasOlder]).toEqual([
			[2, 3],
			true,
			false
		]);
		r.unsubscribe();
	});

	it('drops a loadOlder page still opening when a newest page comes, and ends loadingOlder with that page', async () => {
		const r = readerOf(GATED_ROOM, { account: true });
		r.sockets[0].emit('open');
		r.frame(0, { type: 'challenge', challenge: 'c', id: 'me' });
		r.frame(0, {
			type: 'history',
			messages: [messageAt(10, GATED_ROOM, keyRef(1))],
			hasMore: true
		});
		r.frame(0, { type: 'joined', address: ME, handle: '', id: 'me', publicKey: '0x00' });
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		r.store.loadOlder();
		// the older page arrives and is still being opened when a newest page comes (no quit seen: the guard)
		const releaseOlder = r.keys.hold(keyRef(2));
		r.frame(0, {
			type: 'history',
			before: 10,
			messages: [messageAt(9, GATED_ROOM, keyRef(2))],
			hasMore: false
		});
		r.frame(0, {
			type: 'history',
			messages: [messageAt(11, GATED_ROOM, keyRef(1)), messageAt(12, GATED_ROOM, keyRef(1))],
			hasMore: true
		});
		expect(r.connected().historyLoaded).toBe(false);
		await vi.waitFor(() => expect(r.connected().historyLoaded).toBe(true));
		expect(!!r.connected().loadingOlder).toBe(false);
		releaseOlder();
		await settle();
		expect([r.seqs(), r.connected().hasOlder, !!r.connected().loadingOlder]).toEqual([
			[11, 12],
			true,
			false
		]);
		r.unsubscribe();
	});
});
