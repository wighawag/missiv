import {membersOfConversationID, sameMember, type Address, type Member} from '@missiv/common';
import {MissivError} from '../errors.js';

/**
 * The two members of a 1:1 conversation (ADR-0008), read from its ID: a
 * conversationID of another form (a group's) is refused `invalid_request`
 * until a group scheme exists. The members are the conversationID itself, so
 * this reads nothing.
 */
export function membersOf(conversationID: string): [Member, Member] {
	const members = membersOfConversationID(conversationID);
	if (!members) {
		throw new MissivError('invalid_request', 'a conversation is between two members (conversationIDOf of the two)');
	}
	return members;
}

/**
 * The member `member` is in a 1:1 conversation, and the other one: refused
 * `forbidden` when `member` (its account as its handle) is not one of them.
 */
export function otherMemberOf(conversationID: string, member: Member): Member {
	const [a, b] = membersOf(conversationID);
	if (sameMember(a, member)) {
		return b;
	}
	if (sameMember(b, member)) {
		return a;
	}
	throw new MissivError('forbidden', 'the account is not a member of this conversation as this handle');
}

/** Refused `forbidden` unless `account` is the account of a member of the 1:1 conversation (as any handle). */
export function requireMemberAccount(conversationID: string, account: Address): [Member, Member] {
	const members = membersOf(conversationID);
	if (!members.some((member) => member.account === account)) {
		throw new MissivError('forbidden', 'the account is not a member of this conversation');
	}
	return members;
}
