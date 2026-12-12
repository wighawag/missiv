// A member of a conversation (ADR-0008): an account and a handle, the label the
// app chooses inside the account for one of its identities (conquest: an
// empire id), empty for an app that has none. missiv proves the account and
// never the handle: whether an account may speak for a handle is the app's
// claim, checked by the app's client (`@missiv/client`'s handle resolver).
//
// Written `0x<40 hex>` without a handle and `0x<40 hex>.<handle>` with one; a
// handle never holds `.`, so the form parses back with no lookup. A 1:1
// conversationID is the two members' forms, the greater first, joined by `,`
// (`conversationIDOf`), which the server reads the members back from.
import {z} from 'zod';

type Hex = `0x${string}`;

/** The longest handle, in characters. */
export const MAX_HANDLE_LENGTH = 64;
/** A handle: up to 64 of `[0-9A-Za-z_-]`, case-sensitive; empty for none. */
export const HANDLE_PATTERN = /^[0-9A-Za-z_-]{0,64}$/;
export const HandleSchema = z.string().regex(HANDLE_PATTERN, 'expected a handle (up to 64 of [0-9A-Za-z_-])');

/** A member of a conversation: an account (lowercase) and the app's handle inside it ('' for none). */
export type Member = {account: Hex; handle: string};

const ACCOUNT = /^0x[0-9a-f]{40}$/;
const MEMBER = /^(0x[0-9a-f]{40})(?:\.([0-9A-Za-z_-]{1,64}))?$/;

/** A member from an address (any case) and a handle (default none). Throws on a malformed one. */
export function memberOf(account: string, handle = ''): Member {
	const lower = account.toLowerCase();
	if (!ACCOUNT.test(lower)) {
		throw new Error(`not an account: ${account}`);
	}
	if (!HANDLE_PATTERN.test(handle)) {
		throw new Error(`not a handle: ${handle}`);
	}
	return {account: lower as Hex, handle};
}

/** A member given as an address alone, or as a member: a member. */
export function toMember(member: string | {account: string; handle?: string}): Member {
	return typeof member === 'string' ? memberOf(member) : memberOf(member.account, member.handle ?? '');
}

/** The written form of a member: `0x<40 hex>`, or `0x<40 hex>.<handle>`. */
export function formatMember(member: Member): string {
	return member.handle === '' ? member.account : `${member.account}.${member.handle}`;
}

/** A member's written form read back, or undefined for a malformed one (an uppercase address included). */
export function parseMember(text: string): Member | undefined {
	const match = MEMBER.exec(text);
	return match ? {account: match[1] as Hex, handle: match[2] ?? ''} : undefined;
}

/** Whether two members are the same: the same account (any case) and the same handle. */
export function sameMember(a: Member, b: Member): boolean {
	return a.account.toLowerCase() === b.account.toLowerCase() && a.handle === b.handle;
}
