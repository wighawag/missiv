// Member handles on the client (ADR-0008): the app's holdings of a handle, how
// a sender handle reads against them, and a handle's history merged across the
// accounts that held it.
import { describe, expect, it } from 'vitest';
import {
	checkSenderHandle,
	currentHolder,
	handleTimeline,
	heldAt,
	holderAt,
	type HandleHolding,
	type HandleResolver
} from './handles.js';

const Y = `0x${'1'.repeat(40)}` as const;
const Z = `0x${'2'.repeat(40)}` as const;
// empire X: Y's until 1000, Z's since
const holdings: HandleHolding[] = [
	{ account: Y, until: 1000 },
	{ account: Z, from: 1000 }
];
const resolver: HandleResolver = {
	holdings: async (handle) => ({ holdings: handle === 'x' ? holdings : [] })
};
const scope = { domain: 'example.com', namespace: 'world' };

describe('the holdings of a handle', () => {
	it('say who held it when, and who holds it now', () => {
		expect(holderAt(holdings, 999)).toBe(Y);
		expect(holderAt(holdings, 1000)).toBe(Z);
		expect(currentHolder(holdings)).toBe(Z);
		expect(heldAt(holdings, Y, 500)).toBe(true);
		expect(heldAt(holdings, Y.toUpperCase().replace('0X', '0x') as `0x${string}`, 500)).toBe(true);
		expect(heldAt(holdings, Y, 1500)).toBe(false);
		expect(currentHolder([])).toBeUndefined();
	});
});

describe('a sender handle', () => {
	const message = (sender: `0x${string}`, senderHandle: string, serverTimestamp: number) => ({
		...scope,
		sender,
		senderHandle,
		serverTimestamp
	});

	it("is held when the sender's account held it at the server's time, not-held otherwise", async () => {
		expect(await checkSenderHandle(message(Y, 'x', 500), resolver)).toBe('held');
		expect(await checkSenderHandle(message(Z, 'x', 1500), resolver)).toBe('held');
		// sent by the former holder after the transfer, or claimed by an account that never held it
		expect(await checkSenderHandle(message(Y, 'x', 1500), resolver)).toBe('not-held');
		expect(await checkSenderHandle(message(Z, 'x', 500), resolver)).toBe('not-held');
		expect(await checkSenderHandle(message(Y, 'nobody', 500), resolver)).toBe('not-held');
	});

	it("is unchecked without a resolver, and none (an account's own) is always held", async () => {
		expect(await checkSenderHandle(message(Y, 'x', 500), undefined)).toBe('unchecked');
		expect(await checkSenderHandle(message(Y, '', 500), undefined)).toBe('held');
	});

	it("is pending when stored after the resolver's knownUntil, and judged at or before it", async () => {
		// the resolver has synced up to 1200
		const lagging: HandleResolver = { holdings: async () => ({ holdings, knownUntil: 1200 }) };
		expect(await checkSenderHandle(message(Y, 'x', 500), lagging)).toBe('held');
		expect(await checkSenderHandle(message(Y, 'x', 1100), lagging)).toBe('not-held');
		expect(await checkSenderHandle(message(Z, 'x', 1200), lagging)).toBe('held');
		// after it: not judged, whoever sent it
		expect(await checkSenderHandle(message(Z, 'x', 1201), lagging)).toBe('pending');
		expect(await checkSenderHandle(message(Y, 'x', 5000), lagging)).toBe('pending');
		// no handle: an account's own, never pending
		expect(await checkSenderHandle(message(Y, '', 5000), lagging)).toBe('held');
	});

	it('is judged again once the resolver advances: a status is never cached', async () => {
		// empire x moved from Y to Z at 2000, which the resolver has not seen yet
		let knowledge = { holdings: [{ account: Y }] as HandleHolding[], knownUntil: 1500 };
		const advancing: HandleResolver = { holdings: async () => knowledge };
		const fromZ = message(Z, 'x', 2500);
		expect(await checkSenderHandle(fromZ, advancing)).toBe('pending');
		knowledge = {
			holdings: [
				{ account: Y, until: 2000 },
				{ account: Z, from: 2000 }
			],
			knownUntil: 3000
		};
		expect(await checkSenderHandle(fromZ, advancing)).toBe('held');
	});

	it('throws when the resolver cannot answer: no verdict', async () => {
		const failing: HandleResolver = {
			holdings: async () => {
				throw new Error('the chain is unreachable');
			}
		};
		await expect(checkSenderHandle(message(Y, 'x', 500), failing)).rejects.toThrow();
	});
});

describe("a handle's timeline", () => {
	it('merges the threads with each holder by server time, with a marker where the holder changed', () => {
		const timeline = handleTimeline({
			handle: 'x',
			threads: [
				{
					account: Z,
					messages: [
						{ seq: 1, serverTimestamp: 1000, text: 'hello from Z' },
						{ seq: 2, serverTimestamp: 1200, text: 'again' }
					]
				},
				{
					account: Y,
					messages: [
						{ seq: 1, serverTimestamp: 100, text: 'hello from Y' },
						{ seq: 2, serverTimestamp: 900, text: 'bye' }
					]
				}
			],
			holdings
		});
		expect(
			timeline.map((entry) =>
				entry.type === 'message' ? entry.message.text : `${entry.from}->${entry.to}`
			)
		).toEqual(['hello from Y', 'bye', `${Y}->${Z}`, 'hello from Z', 'again']);
	});

	it("marks every message after the resolver's knownUntil provisional, and draws no transfer it has not seen", () => {
		const timeline = handleTimeline({
			handle: 'x',
			threads: [
				{
					account: Z,
					messages: [
						{ seq: 1, serverTimestamp: 1000, text: 'hello from Z' },
						{ seq: 2, serverTimestamp: 1200, text: 'after knownUntil' }
					]
				},
				{ account: Y, messages: [{ seq: 1, serverTimestamp: 100, text: 'hello from Y' }] }
			],
			holdings,
			knownUntil: 1100
		});
		expect(
			timeline.map((entry) =>
				entry.type === 'message'
					? `${entry.message.text}${entry.provisional ? ' (provisional)' : ''}`
					: `${entry.from}->${entry.to}`
			)
		).toEqual(['hello from Y', `${Y}->${Z}`, 'hello from Z', 'after knownUntil (provisional)']);
	});

	it('judges a message stored exactly at knownUntil, and draws a transfer where the holdings date it, past knownUntil too', () => {
		const show = (knownUntil: number) =>
			handleTimeline({
				handle: 'x',
				threads: [
					{ account: Y, messages: [{ seq: 1, serverTimestamp: 900, text: 'at knownUntil' }] },
					{ account: Z, messages: [{ seq: 1, serverTimestamp: 1100, text: 'from Z' }] }
				],
				holdings,
				knownUntil
			}).map((entry) =>
				entry.type === 'message'
					? `${entry.message.text}${entry.provisional ? ' (provisional)' : ''}`
					: `${entry.from}->${entry.to}`
			);
		expect(show(900)).toEqual(['at knownUntil', `${Y}->${Z}`, 'from Z (provisional)']);
	});
});
