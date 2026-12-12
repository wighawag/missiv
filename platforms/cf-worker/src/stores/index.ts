// Cloudflare's store ports (ADR-0005), as the Worker's routes use them: D1 for
// the KeyDirectory only, behind an in-isolate cache of its lookups; a
// Conversation Durable Object per (domain, namespace, conversationID) as the
// ConversationStore; an Inbox Durable Object per (domain, user) as the Inbox
// and its live side. Every method here is one call to one object (the append
// adds the recipient's cached directory read for the push).
import type {Address, Member, Message} from '@missiv/common';
import {
	cachedKeyDirectory,
	parseConversationCursor as parseCursor,
	SQLKeyDirectory,
	type AppendResult,
	type KeyDirectoryCache,
	type LiveInboxRouter,
	type PushRecipient,
	type Stores,
} from '@missiv/server';
import {RemoteD1} from 'remote-sql-d1';
import type {CloudflareWorkerEnv} from '../env.js';
import type {ConversationAppendResult} from './conversation.js';
import {SESSION_CLAIMS_HEADER} from './inbox.js';
import {conversationKeyOf, conversationObject, inboxObject} from './names.js';

export {ServerObjectConversation} from './conversation.js';
export {ServerObjectInbox, SESSION_CLAIMS_HEADER} from './inbox.js';
export {conversationObject, conversationObjectName, inboxObject, inboxObjectName} from './names.js';

/**
 * How long an isolate answers a key lookup from its cache (`cachedKeyDirectory`):
 * 5 s, so a key replacement registered on another isolate is seen within that
 * long (see the cache's decisions).
 */
export const KEY_CACHE_TTL_MS = 5_000;

/** The position a conversation-list cursor (`<lastMessageAt>:<conversationID>:<handle>`) names; 400 for a malformed one. */
export function parseConversationCursor(cursor: string | undefined): [number, string, string] | undefined {
	return cursor === undefined ? undefined : parseCursor(cursor);
}

export function createCloudflareStores(env: CloudflareWorkerEnv, cache: KeyDirectoryCache): Stores {
	const keys = cachedKeyDirectory(new SQLKeyDirectory(new RemoteD1(env.DB)), {cache, ttlMs: KEY_CACHE_TTL_MS});
	const inbox = (domain: string, user: Address) => inboxObject(env, domain, user);
	const owner = (domain: string, user: Address) => ({domain, user});

	/** the recipient to push to: their app origin, from their current key set, when they are registered */
	async function pushTo(domain: string, recipient: Member): Promise<PushRecipient[]> {
		const {domainUser} = await keys.getDomainUser(domain, recipient.account);
		return domainUser ? [{address: recipient.account, handle: recipient.handle, appOrigin: domainUser.appOrigin}] : [];
	}

	return {
		keys,
		conversations: {
			async append(message, members, now): Promise<AppendResult> {
				const key = conversationKeyOf(message);
				const result = (await conversationObject(env, key).append(
					key,
					message,
					members,
					now,
				)) as ConversationAppendResult;
				if (result.status !== 'appended') {
					return result;
				}
				return {
					...result,
					// never to the sender's own account (two of its handles), nor to one who blocked them
					pushTo:
						result.hiddenFrom || members.sender.account === members.recipient.account
							? []
							: await pushTo(message.domain, members.recipient),
					// the Conversation object updated both inboxes, and retries what failed
					pendingInboxUpdates: [],
				};
			},
			async listMessages(reader, key, page) {
				return (await conversationObject(env, conversationKeyOf(key)).listMessages(
					conversationKeyOf(key),
					reader,
					page,
				)) as {messages: Message[]; hasMore: boolean};
			},
		},
		inbox: {
			async update(update) {
				await inbox(update.domain, update.user).update(owner(update.domain, update.user), update);
			},
			async getConversations(user, key) {
				return inbox(key.domain, user).getConversations(owner(key.domain, user), conversationKeyOf(key));
			},
			async listConversations(user, scope, page) {
				return inbox(scope.domain, user).listConversations(
					owner(scope.domain, user),
					{domain: scope.domain, namespace: scope.namespace},
					{status: page.status, handle: page.handle, before: parseConversationCursor(page.before), limit: page.limit},
				);
			},
			async accept(member, key) {
				await inbox(key.domain, member.account).accept(
					owner(key.domain, member.account),
					conversationKeyOf(key),
					member.handle,
				);
			},
			async reject(member, key, other, now) {
				await inbox(key.domain, member.account).reject(
					owner(key.domain, member.account),
					conversationKeyOf(key),
					member.handle,
					{account: other.account, handle: other.handle},
					now,
				);
			},
			async block(user, domain, target, now) {
				await inbox(domain, user).block(owner(domain, user), {account: target.account, handle: target.handle}, now);
			},
			async unblock(user, domain, target) {
				await inbox(domain, user).unblock(owner(domain, user), {account: target.account, handle: target.handle});
			},
			async changes(user, domain, page) {
				return inbox(domain, user).changes(owner(domain, user), page);
			},
			async markRead(member, key, seq) {
				await inbox(key.domain, member.account).markRead(
					owner(key.domain, member.account),
					conversationKeyOf(key),
					member.handle,
					seq,
				);
			},
			async getSettings(user, domain) {
				return inbox(domain, user).getSettings(owner(domain, user));
			},
			async setSettings(user, domain, settings) {
				return inbox(domain, user).setSettings(owner(domain, user), settings);
			},
		},
	};
}

/** The live channel's router (`LiveInboxRouter`): each socket goes to its user's Inbox object, which holds it and pushes to it. */
export function createLiveInboxRouter(env: CloudflareWorkerEnv): LiveInboxRouter {
	return {
		isOnline(domain, user) {
			return inboxObject(env, domain, user).isOnline({domain, user});
		},
		async accept(request, claims) {
			const headers = new Headers(request.headers);
			headers.set(SESSION_CLAIMS_HEADER, JSON.stringify(claims));
			return inboxObject(env, claims.domain, claims.account).fetch(request.url, {headers});
		},
	};
}
