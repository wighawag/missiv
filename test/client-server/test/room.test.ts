// The Room driven directly on fake sockets, against the harness's database (its
// history in SQL, ADR-0009): no platform, no port. A contract-gated room asks a
// scripted chain on a loopback port, whose answer the test sets.
import {describe, it, expect, beforeEach, afterEach} from 'vitest';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {startFakeChain} from './fake-chain.js';
import {Room, SQLRoomHistory, createInProcessRooms} from '@missiv/server';
import {keySetRef, signRequest, type KeySet} from 'delegated-identity';
import {newULID, signRoomMessage, ulidAt, type RoomMessageToSend, type RoomServerFrame} from '@missiv/common';
import {
	createHarness,
	createUser,
	newKeySet,
	publicOf,
	APP_ORIGIN,
	DOMAIN,
	type Harness,
	type TestUser,
} from './setup.js';

type FakeSocket = {sent: string[]; send(m: string): void; close(): void};

function createRoom(h: Harness, name: string, env: Record<string, string> = {}) {
	const sweeps: (number | undefined)[] = [];
	class TestRoom extends (Room as any) {
		getDB() {
			return h.db;
		}
		getRateLimiter() {
			return {fetch: async () => new Response('0')};
		}
		getRoomHistory() {
			return new SQLRoomHistory(h.db);
		}
		scheduleSweep(at: number | undefined) {
			sweeps.push(at);
		}
		getStorage() {
			throw new Error('a room keeps no key-value history');
		}
		getWebSockets() {
			return [];
		}
		saveSocketData() {}
		retrieveSocketData() {
			return {};
		}
		async upgradeWebsocket() {
			return new Response();
		}
		async handleErrors(_: unknown, f: () => Promise<Response>) {
			return f();
		}
	}
	const room: any = new TestRoom(env);
	room.instantiate();
	const [domain, authorization] = name.slice(1).split('!');
	room.identifier = {
		name,
		domain,
		authorization,
		serverOrigin: 'http://localhost',
		path: `/api/public/room/${name}/ws`,
	};
	return {room, sweeps};
}

type Socket = FakeSocket & {challenge: string; frames(): RoomServerFrame[]};

async function connect(room: any): Promise<Socket> {
	const ws: FakeSocket = {sent: [], send: (m) => ws.sent.push(m), close() {}};
	await room.webSocketOpen(ws, {ip: '127.0.0.1'});
	const frames = () => ws.sent.filter((m) => m !== 'pong').map((m) => JSON.parse(m) as RoomServerFrame);
	const challenge = frames().find((f) => f.type === 'challenge');
	return Object.assign(ws, {challenge: challenge?.type === 'challenge' ? challenge.challenge : '', frames});
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Log in as `user` (as `handle`), the challenge signed by its key set's signing key (or another key set's). */
async function login(room: any, ws: Socket, user: TestUser, options: {handle?: string; keySet?: KeySet} = {}) {
	const signature = await signRequest(
		{serverOrigin: 'http://localhost', method: 'GET', path: room.identifier.path, body: ws.challenge},
		(options.keySet ?? user.keySet).signing.privateKey,
	);
	await room.webSocketMessage(
		ws,
		JSON.stringify({
			type: 'login',
			address: user.address,
			signature,
			...(options.handle !== undefined ? {handle: options.handle} : {}),
		}),
	);
	// the rate limiter counts the login too, and lifts its cooldown a tick later
	await tick();
}

/** A room message from `user` (as `handle`), signed by its key set (or `signer`'s). */
async function roomMessage(
	room: any,
	user: TestUser,
	content: string,
	options: {handle?: string; signer?: KeySet; messageID?: string; roomName?: string} = {},
): Promise<RoomMessageToSend> {
	const message = {
		domain: DOMAIN,
		room: options.roomName ?? room.identifier.name,
		messageID: options.messageID ?? newULID(),
		sender: user.address,
		senderHandle: options.handle ?? '',
		senderKeyRef: await keySetRef(publicOf(user.keySet)),
		content,
	};
	return {...message, signature: await signRoomMessage(message, (options.signer ?? user.keySet).signing.privateKey)};
}

async function send(room: any, ws: Socket, message: RoomMessageToSend) {
	await room.webSocketMessage(ws, JSON.stringify({type: 'message', message}));
	await tick();
}

const contents = (ws: Socket) =>
	ws
		.frames()
		.flatMap((f) =>
			f.type === 'message' ? [f.message.content] : f.type === 'history' ? f.messages.map((m) => m.content) : [],
		);
const errors = (ws: Socket) => ws.frames().flatMap((f) => (f.type === 'error' ? [f.code] : []));

let h: Harness;
let A: TestUser;
let B: TestUser;

beforeEach(async () => {
	h = createHarness();
	[A, B] = await Promise.all([createUser(), createUser()]);
	await h.registerAll([A, B]);
});

describe('public room: signed messages', () => {
	it('stores and relays a message signed by the logged-in member, to every reader', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`);
		const [ws, reader] = [await connect(room), await connect(room)];
		await login(room, ws, A);
		const joined = reader.frames().find((f) => f.type === 'joined');
		expect(joined).toMatchObject({address: A.address, handle: '', publicKey: A.keySet.signing.publicKey});
		const message = await roomMessage(room, A, 'hello');
		await send(room, ws, message);
		const relayed = reader.frames().find((f) => f.type === 'message');
		expect(relayed?.type === 'message' && relayed.message).toMatchObject({...message, seq: 1});
		expect(contents(ws)).toContain('hello');
	});

	it('refuses a login not signed by the current key set, and one by a replaced key set', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`);
		const ws = await connect(room);
		await login(room, ws, A, {keySet: newKeySet()});
		expect(errors(ws)).toEqual(['unauthenticated']);
		const replacement = newKeySet();
		await h.api.register(
			{
				type: 'register',
				domain: DOMAIN,
				appOrigin: APP_ORIGIN,
				address: A.address,
				keySet: publicOf(replacement),
				ownershipSignature: await A.signPublication(replacement),
			},
			{privateKey: replacement.signing.privateKey},
		);
		const again = await connect(room);
		await login(room, again, A);
		expect(errors(again)).toEqual(['unauthenticated']);
	});

	it('refuses a message not logged in, forged, for another room or member, too long, or stale; stores none', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`, {ROOM_MESSAGE_MAX_LENGTH: '10'});
		const ws = await connect(room);
		await send(room, ws, await roomMessage(room, A, 'not in'));
		await login(room, ws, A);
		await send(room, ws, await roomMessage(room, A, 'forged', {signer: B.keySet}));
		await send(room, ws, await roomMessage(room, A, 'elsewhere', {roomName: `@${DOMAIN}!x`}));
		await send(room, ws, await roomMessage(room, A, 'handle', {handle: 'other'}));
		await send(room, ws, await roomMessage(room, B, 'as B'));
		await send(room, ws, await roomMessage(room, A, 'far too long'));
		await send(room, ws, await roomMessage(room, A, 'stale', {messageID: ulidAt(Date.now() - 3_600_000)}));
		expect(errors(ws)).toEqual([
			'unauthenticated',
			'forbidden',
			'invalid_request',
			'forbidden',
			'forbidden',
			'invalid_request',
			'stale',
		]);
		const refused = ws.frames().filter((f) => f.type === 'error');
		expect(refused.every((f) => f.type === 'error' && typeof f.messageID === 'string')).toBe(true);
		expect((await new SQLRoomHistory(h.db).page(room.identifier.name, {limit: 10})).messages).toEqual([]);
	});

	it('answers a retry with the stored message to its sender only, and another signature as a conflict', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`);
		const [ws, reader] = [await connect(room), await connect(room)];
		await login(room, ws, A);
		const message = await roomMessage(room, A, 'once');
		await send(room, ws, message);
		await send(room, ws, message);
		expect(reader.frames().filter((f) => f.type === 'message')).toHaveLength(1);
		expect(ws.frames().filter((f) => f.type === 'message')).toHaveLength(2);
		const other = await roomMessage(room, A, 'other', {messageID: message.messageID});
		await send(room, ws, other);
		expect(errors(ws)).toEqual(['conflict']);
	});
});

describe('history', () => {
	it('sends the newest 50 on opening, and older pages on demand, in seq order', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`);
		const history = new SQLRoomHistory(h.db);
		for (let i = 1; i <= 60; i++) {
			await history.append(room.identifier.name, await roomMessage(room, A, `m${i}`), 1000 + i, 0);
		}
		const ws = await connect(room);
		const first = ws.frames().find((f) => f.type === 'history');
		expect(first?.type === 'history' && [first.messages[0].seq, first.messages.length, first.hasMore]).toEqual([
			11,
			50,
			true,
		]);
		// not charged to the rate limiter, logged in or not
		await room.webSocketMessage(ws, JSON.stringify({type: 'history', before: 11, limit: 6}));
		await room.webSocketMessage(ws, JSON.stringify({type: 'history', before: 5}));
		const pages = ws.frames().filter((f) => f.type === 'history');
		expect(
			pages.slice(1).map((p) => p.type === 'history' && [p.messages.map((m) => m.seq), p.hasMore, p.before]),
		).toEqual([
			[[5, 6, 7, 8, 9, 10], true, 11],
			[[1, 2, 3, 4], false, 5],
		]);
	});

	it('answers one history frame at a time per session', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`);
		const ws = await connect(room);
		await Promise.all([
			room.webSocketMessage(ws, JSON.stringify({type: 'history'})),
			room.webSocketMessage(ws, JSON.stringify({type: 'history'})),
		]);
		expect(errors(ws)).toEqual(['rate_limited']);
		expect(ws.frames().filter((f) => f.type === 'history')).toHaveLength(2); // the newest page on opening, then one
	});

	it('keeps ROOM_HISTORY_LIMIT messages per room', async () => {
		const {room} = createRoom(h, `@${DOMAIN}`, {ROOM_HISTORY_LIMIT: '3'});
		const ws = await connect(room);
		await login(room, ws, A);
		for (let i = 1; i <= 5; i++) {
			await send(room, ws, await roomMessage(room, A, `m${i}`));
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const page = await new SQLRoomHistory(h.db).page(room.identifier.name, {limit: 10});
		expect(page.messages.map((m) => m.content)).toEqual(['m3', 'm4', 'm5']);
	});
});

/** A chain answering the rooms' `eth_call`: admitted (0x01) when `admits(data)`, else 0x00; or down. */
async function startAdmissionChain() {
	const state = {admits: (_data: string) => true, down: false, calls: 0};
	const server: Server = createServer((request, response) => {
		let body = '';
		request.on('data', (chunk) => (body += chunk));
		request.on('end', () => {
			if (state.down) {
				response.writeHead(503).end();
				return;
			}
			const call = JSON.parse(body) as {id: number; method: string; params: [{data: string}]};
			state.calls++;
			const result = call.method === 'eth_call' && state.admits(call.params[0].data.toLowerCase()) ? '0x01' : '0x00';
			response
				.writeHead(200, {'content-type': 'application/json'})
				.end(JSON.stringify({jsonrpc: '2.0', id: call.id, result}));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {state, url, close: () => new Promise<void>((resolve) => server.close(() => resolve()))};
}

describe('a gated room with handles (ADR-0009)', () => {
	const EMPIRE = 'e'.repeat(64);
	const OTHER_EMPIRE = 'f'.repeat(64);
	let chain: Awaited<ReturnType<typeof startAdmissionChain>>;
	let name: string;
	const env = () => ({CHAIN_1: chain.url});
	// "may this account speak as this empire in faction 7": the call names both
	const callData = '0x1234(address)(handle)';

	beforeEach(async () => {
		chain = await startAdmissionChain();
		name = `@${DOMAIN}!1:0x${'11'.repeat(20)}:${callData}:0x01`;
	});
	afterEach(async () => {
		await chain.close();
	});

	it('admits the member the contract names, as its handle, and shows nothing before that', async () => {
		chain.state.admits = (data) => data.includes(A.address.slice(2)) && data.endsWith(EMPIRE);
		const {room} = createRoom(h, name, env());
		await new SQLRoomHistory(h.db).append(name, await roomMessage(room, A, 'earlier', {handle: EMPIRE}), 1000, 0);
		const [ws, outsider] = [await connect(room), await connect(room)];
		// nothing for a session not admitted: no roster, no history
		expect(ws.frames().map((f) => f.type)).toEqual(['challenge']);
		await login(room, ws, A, {handle: 'not-hex'});
		await login(room, ws, A, {handle: OTHER_EMPIRE});
		await login(room, outsider, B, {handle: EMPIRE});
		expect(errors(ws)).toEqual(['invalid_request', 'forbidden']);
		expect(errors(outsider)).toEqual(['forbidden']);
		await login(room, ws, A, {handle: EMPIRE});
		expect(contents(ws)).toEqual(['earlier']);
		await send(room, ws, await roomMessage(room, A, 'as my empire', {handle: EMPIRE}));
		expect(contents(ws)).toEqual(['earlier', 'as my empire']);
		// the outsider read nothing, and cannot page back
		expect(contents(outsider)).toEqual([]);
		await room.webSocketMessage(outsider, JSON.stringify({type: 'history'}));
		expect(errors(outsider)).toEqual(['forbidden', 'forbidden']);
		const joined = ws.frames().find((f) => f.type === 'joined');
		expect(joined).toMatchObject({address: A.address, handle: EMPIRE});
	});

	it('demotes a member the contract stops admitting at its next re-check, and keeps one when the chain is down', async () => {
		let admitted = true;
		chain.state.admits = (data) => (data.includes(A.address.slice(2)) ? admitted : true);
		const {room, sweeps} = createRoom(h, name, env());
		const [ws, other] = [await connect(room), await connect(room)];
		await login(room, ws, A, {handle: EMPIRE});
		await login(room, other, B, {handle: OTHER_EMPIRE});
		expect(sweeps.at(-1)).toBeGreaterThan(Date.now() + 50_000);

		// within the TTL: no call
		const calls = chain.state.calls;
		await room.sweepAdmissions(Date.now() + 1_000);
		expect(chain.state.calls).toBe(calls);

		// past it, the chain down: kept, and tried again in a minute, not in a loop
		chain.state.down = true;
		await room.sweepAdmissions(Date.now() + 61_000);
		expect(errors(ws)).toEqual([]);
		expect(sweeps.at(-1)).toBeGreaterThan(Date.now() + 50_000);
		const whileDown = chain.state.calls;
		await room.sweepAdmissions(Date.now() + 30_000);
		expect(chain.state.calls).toBe(whileDown);
		chain.state.down = false;

		// past it, refused: logged out, told, and the others see it quit
		admitted = false;
		await room.sweepAdmissions(Date.now() + 61_000);
		expect(errors(ws)).toEqual(['forbidden']);
		expect(ws.frames().some((f) => f.type === 'quit' && f.address === A.address)).toBe(true);
		expect(other.frames().some((f) => f.type === 'quit' && f.address === A.address)).toBe(true);
		await send(room, other, await roomMessage(room, B, 'after', {handle: OTHER_EMPIRE}));
		expect(contents(ws)).not.toContain('after');
		await send(room, ws, await roomMessage(room, A, 'still?', {handle: EMPIRE}));
		expect(errors(ws)).toEqual(['forbidden', 'unauthenticated']);
	});

	it('drops a verdict that comes back after the session became another member', async () => {
		chain.state.admits = () => true;
		const {room} = createRoom(h, name, env());
		const ws = await connect(room);
		await login(room, ws, A, {handle: EMPIRE});
		let answer!: (verdict: string) => void;
		room.admission = () => new Promise((resolve) => (answer = resolve));
		const [session] = [...room.sessions.values()];
		const sweep = room.ensureAdmitted(ws, session, Date.now() + 61_000);
		// meanwhile it logs out and in as its other empire
		room.admission = async () => 'admitted';
		await room.webSocketMessage(ws, JSON.stringify({type: 'logout'}));
		await tick();
		await login(room, ws, A, {handle: OTHER_EMPIRE});
		answer('refused');
		expect(await sweep).toBe(true);
		expect(errors(ws)).toEqual([]);
		expect(session.handle).toBe(OTHER_EMPIRE);
		expect(session.authorized).toBe(true);
	});

	it('checks a stale admission again before a send', async () => {
		let admitted = true;
		chain.state.admits = () => admitted;
		const {room} = createRoom(h, name, env());
		const ws = await connect(room);
		await login(room, ws, A, {handle: EMPIRE});
		admitted = false;
		// the admission is older than the TTL
		for (const session of room.sessions.values()) session.admittedAt = Date.now() - 61_000;
		await send(room, ws, await roomMessage(room, A, 'refused', {handle: EMPIRE}));
		expect(errors(ws)).toEqual(['forbidden']);
		expect((await new SQLRoomHistory(h.db).page(name, {limit: 10})).messages).toEqual([]);
	});

	it('refuses a login when the chain is not configured or down: unavailable, never admitted', async () => {
		const {room} = createRoom(h, `@${DOMAIN}!9:0x${'11'.repeat(20)}:0x12(address):0x01`);
		const ws = await connect(room);
		await login(room, ws, A);
		expect(errors(ws)).toEqual(['unavailable']);
		await send(room, ws, await roomMessage(room, A, 'not allowed here'));
		expect(errors(ws)).toEqual(['unavailable', 'unauthenticated']);
	});
});

describe('a contract account (identity chain, ADR-0007)', () => {
	it('logs in while its code accepts the key set, and is refused once it does not', async () => {
		const chain = await startFakeChain();
		try {
			const env = {
				IDENTITY_CHAINS: `${DOMAIN}=${chain.state.chainId}@${chain.url}`,
				IDENTITY_PROOF_TTL_SECONDS: '0',
				IDENTITY_CODE_TTL_SECONDS: '0',
				IDENTITY_REFUSAL_TTL_SECONDS: '0',
			};
			const h = createHarness(env);
			await h.setupDatabase();
			const S = await chain.createContractUser();
			await h.api.register(
				{
					type: 'register',
					domain: DOMAIN,
					appOrigin: APP_ORIGIN,
					address: S.address,
					keySet: publicOf(S.keySet),
					ownershipSignature: S.ownershipSignature,
				},
				{privateKey: S.keySet.signing.privateKey},
			);
			const {room} = createRoom(h, `@${DOMAIN}`, env);
			const ws = await connect(room);
			await login(room, ws, S);
			expect(ws.frames().find((f) => f.type === 'joined')).toMatchObject({address: S.address});

			// an unreadable chain: unavailable, never a refusal
			chain.state.down = true;
			const {room: down} = createRoom(h, `@${DOMAIN}`, env);
			const waiting = await connect(down);
			await login(down, waiting, S);
			expect(errors(waiting)).toContain('unavailable');
			chain.state.down = false;

			S.rotate();
			const {room: later} = createRoom(h, `@${DOMAIN}`, env);
			const refused = await connect(later);
			await login(later, refused, S);
			expect(errors(refused)).toContain('forbidden');
			expect(refused.frames().find((f) => f.type === 'joined')).toBeUndefined();
		} finally {
			await chain.close();
		}
	});
});

describe('in-process rooms (createInProcessRooms)', () => {
	it('refuses a room name with an empty or a second authorization', async () => {
		const rooms = createInProcessRooms({getDB: () => h.db});
		for (const name of [`@${DOMAIN}!`, `@${DOMAIN}!a!b`, '@', `@${DOMAIN} x`]) {
			const room = rooms.getRoom({}, name);
			const refused = room.prepareConnection(
				new Request(`http://localhost/api/public/room/${encodeURIComponent(name)}/ws`),
			);
			expect(refused?.status).toBe(400);
		}
	});

	it('one room per name, its history in the SQL database: another process finds it', async () => {
		const rooms = createInProcessRooms({getDB: () => h.db});
		const room = rooms.getRoom({}, `@${DOMAIN}`);
		expect(rooms.getRoom({}, `@${DOMAIN}`)).toBe(room);
		const refused = room.prepareConnection(new Request(`http://localhost/api/public/room/${DOMAIN}/ws`));
		expect(refused?.status).toBe(400);
		expect(room.prepareConnection(new Request(`http://localhost/api/public/room/@${DOMAIN}/ws`))).toBeUndefined();

		const ws = await connect(room);
		room.addWebSocket(ws as any);
		await login(room, ws, A);
		await send(room, ws, await roomMessage(room, A, 'kept'));
		await room.webSocketClose(ws as any, 1000, '', true);
		expect(room.getWebSockets()).toEqual([]);

		// a restart: another process's room of the same name, on the same database
		const restarted = createInProcessRooms({getDB: () => h.db}).getRoom({}, `@${DOMAIN}`);
		restarted.prepareConnection(new Request(`http://localhost/api/public/room/@${DOMAIN}/ws`));
		const reader = await connect(restarted);
		expect(contents(reader)).toEqual(['kept']);
	});
});
