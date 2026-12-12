// The ids 0.6's messaging rests on: a messageID's time (the server's window
// check), a ULID of another time (a send composed again under the server's
// clock), and the two members a 1:1 conversationID names.
import {describe, it, expect} from 'vitest';
import {newULID, ulidAt, ulidTime} from './ids.js';
import {conversationIDOf, membersOfConversationID} from './index.js';

describe('a ULID', () => {
	it('carries its time, newULID and ulidAt alike', () => {
		const now = Date.now();
		expect(ulidTime(newULID(now))).toBe(now);
		expect(ulidTime(ulidAt(now - 3_600_000))).toBe(now - 3_600_000);
		expect(ulidTime('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(1469922850259);
	});

	it('has no time when malformed', () => {
		expect(ulidTime('short')).toBeNaN();
		expect(ulidTime('U1ARZ3NDEKTSV4RRFFQ69G5FAV')).toBeNaN();
	});
});

describe('a conversationID (ADR-0008)', () => {
	const a = `0x${'a'.repeat(40)}` as const;
	const b = `0x${'b'.repeat(40)}` as const;
	const member = (account: `0x${string}`, handle = '') => ({account, handle});

	it('is the two members, the greater first, joined by a comma', () => {
		expect(conversationIDOf([a, b])).toBe(`${b},${a}`);
		expect(conversationIDOf([member(a, 'e1'), member(b, 'e2')])).toBe(`${b}.e2,${a}.e1`);
		expect(conversationIDOf([member(b, 'e2'), member(a, 'e1')])).toBe(`${b}.e2,${a}.e1`);
		// an address in any case is the account, lowercased
		expect(conversationIDOf([a.toUpperCase().replace('0X', '0x') as `0x${string}`, b])).toBe(`${b},${a}`);
	});

	it('is between two handles of one account, or an account and one of its handles', () => {
		expect(conversationIDOf([member(a, 'e1'), member(a, 'e2')])).toBe(`${a}.e2,${a}.e1`);
		expect(conversationIDOf([a, member(a, 'e1')])).toBe(`${a}.e1,${a}`);
	});

	it('is never of one member with itself, nor of other than two members', () => {
		expect(() => conversationIDOf([a, a])).toThrow();
		expect(() => conversationIDOf([member(a, 'e1'), member(a, 'e1')])).toThrow();
		expect(() => conversationIDOf([a, b, `0x${'c'.repeat(40)}`])).toThrow();
		expect(() => conversationIDOf([member(a, 'not.a.handle'), b])).toThrow();
		expect(() => conversationIDOf([member(a, 'x'.repeat(65)), b])).toThrow();
	});

	it('names its two members back', () => {
		expect(membersOfConversationID(conversationIDOf([a, b]))).toEqual([member(b), member(a)]);
		expect(membersOfConversationID(conversationIDOf([member(a, 'e1'), member(a, 'e2')]))).toEqual([
			member(a, 'e2'),
			member(a, 'e1'),
		]);
		const longest = conversationIDOf([member(a, 'x'.repeat(64)), member(b, 'y'.repeat(64))]);
		expect(longest.length).toBe(215);
		expect(membersOfConversationID(longest)).toEqual([member(b, 'y'.repeat(64)), member(a, 'x'.repeat(64))]);
	});

	it('names none for another form: the other order, a member with itself, 0.6 forms, a malformed member', () => {
		expect(membersOfConversationID(`${a},${b}`)).toBeUndefined();
		expect(membersOfConversationID(`${a},${a}`)).toBeUndefined();
		expect(membersOfConversationID(`${b}${a}`)).toBeUndefined();
		expect(membersOfConversationID(`0x${'c'.repeat(64)}`)).toBeUndefined();
		expect(membersOfConversationID(`${b}.,${a}`)).toBeUndefined();
		expect(membersOfConversationID(`${b}.a:b,${a}`)).toBeUndefined();
		expect(membersOfConversationID(`${b.toUpperCase()},${a}`)).toBeUndefined();
		expect(membersOfConversationID(`${b},${a},${a}`)).toBeUndefined();
	});
});
