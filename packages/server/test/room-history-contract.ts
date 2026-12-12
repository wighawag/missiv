// The room history contract (ADR-0009): what every implementation of the
// `RoomHistory` port must do, as one suite parameterized by the implementation
// and the runner: libSQL under vitest (`room-history.libsql.test.ts`),
// bun:sqlite under `bun test` (`platforms/bun`), and a Room Durable Object's
// SQLite on the Workers runtime (`platforms/cf-worker`). The history is below
// the room's checks: messages carry well-formed but unchecked signatures.
import {newULID, type RoomMessageToSend} from '@missiv/common';
import type {RoomHistory} from '../src/rooms/history.js';
import type {Runner} from './store-contract.js';

export type RoomHistoryImplementation = {
	name: string;
	/** a history; every test uses fresh room names, so it may be shared */
	history(): Promise<RoomHistory>;
};

const SIGNATURE = `0x${'11'.repeat(64)}` as `0x${string}`;
const OTHER_SIGNATURE = `0x${'22'.repeat(64)}` as `0x${string}`;
const KEY_REF = `0x${'33'.repeat(32)}` as `0x${string}`;
const SENDER = `0x${'ab'.repeat(20)}` as `0x${string}`;

let counter = 0;
/** A fresh room name. */
function roomName(gated = false): string {
	counter++;
	return gated
		? `@test.com!1:0x${'00'.repeat(20)}:0x1234(address):0x${counter.toString(16).padStart(4, '0')}`
		: `@room-${Date.now()}-${counter}.test.com`;
}

function messageIn(room: string, content: string, options: {messageID?: string; signature?: `0x${string}`} = {}) {
	const domain = room.slice(1).split('!')[0];
	return {
		domain,
		room,
		messageID: options.messageID ?? newULID(),
		sender: SENDER,
		senderHandle: 'e1',
		senderKeyRef: KEY_REF,
		content,
		signature: options.signature ?? SIGNATURE,
	} satisfies RoomMessageToSend;
}

export function roomHistoryContract(implementation: RoomHistoryImplementation, {describe, it, expect}: Runner) {
	describe(`room history contract: ${implementation.name}`, () => {
		it('appends under a seq per room from 1, with the server time, and gives back the message as sent', async () => {
			const history = await implementation.history();
			const [room, other] = [roomName(), roomName(true)];
			const first = await history.append(room, messageIn(room, 'one'), 1000, 0);
			const second = await history.append(room, messageIn(room, 'two'), 1010, 0);
			const elsewhere = await history.append(other, messageIn(other, 'gated'), 1020, 0);
			expect(first.status === 'appended' && [first.message.seq, first.message.serverTimestamp]).toEqual([1, 1000]);
			expect(second.status === 'appended' && second.message.seq).toBe(2);
			expect(elsewhere.status === 'appended' && elsewhere.message.seq).toBe(1);
			if (first.status !== 'appended') return;
			expect(first.message).toEqual({
				...messageIn(room, 'one', {messageID: first.message.messageID}),
				seq: 1,
				serverTimestamp: 1000,
			});
			expect(elsewhere.status === 'appended' && elsewhere.message.domain).toBe('test.com');
		});

		it('answers a retry with the stored message, and the same messageID with another signature as a conflict', async () => {
			const history = await implementation.history();
			const room = roomName();
			const message = messageIn(room, 'once');
			await history.append(room, message, 1000, 0);
			const retry = await history.append(room, message, 2000, 0);
			expect(retry.status === 'duplicate' && [retry.message.seq, retry.message.serverTimestamp]).toEqual([1, 1000]);
			const forged = await history.append(room, {...message, content: 'other', signature: OTHER_SIGNATURE}, 3000, 0);
			expect(forged.status).toBe('conflict');
			const page = await history.page(room, {limit: 10});
			expect(page.messages.map((m) => m.content)).toEqual(['once']);
		});

		it('pages back in seq order: the newest page, then before a seq', async () => {
			const history = await implementation.history();
			const room = roomName();
			for (let i = 1; i <= 7; i++) {
				await history.append(room, messageIn(room, `m${i}`), 1000 + i, 0);
			}
			const seqs = async (page: {before?: number; limit: number}) => {
				const result = await history.page(room, page);
				return [result.messages.map((m) => m.seq), result.hasMore];
			};
			expect(await seqs({limit: 3})).toEqual([[5, 6, 7], true]);
			expect(await seqs({before: 5, limit: 3})).toEqual([[2, 3, 4], true]);
			expect(await seqs({before: 3, limit: 3})).toEqual([[1, 2], false]);
			expect(await seqs({limit: 10})).toEqual([[1, 2, 3, 4, 5, 6, 7], false]);
			expect(await history.page(roomName(), {limit: 10})).toEqual({messages: [], hasMore: false});
		});

		it('keeps the newest `limit` messages of a room, pruned on write; seqs go on from where they were', async () => {
			const history = await implementation.history();
			const [room, other] = [roomName(), roomName()];
			await history.append(other, messageIn(other, 'kept elsewhere'), 999, 3);
			for (let i = 1; i <= 5; i++) {
				await history.append(room, messageIn(room, `m${i}`), 1000 + i, 3);
			}
			const page = await history.page(room, {limit: 10});
			expect(page.messages.map((m) => [m.seq, m.content])).toEqual([
				[3, 'm3'],
				[4, 'm4'],
				[5, 'm5'],
			]);
			expect(page.hasMore).toBe(false);
			const next = await history.append(room, messageIn(room, 'm6'), 1006, 3);
			expect(next.status === 'appended' && next.message.seq).toBe(6);
			expect((await history.page(other, {limit: 10})).messages.map((m) => m.content)).toEqual(['kept elsewhere']);
		});
	});
}
