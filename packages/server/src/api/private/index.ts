import {Hono} from 'hono';
import {
	ActionAcceptSchema,
	ActionBlockSchema,
	ActionGetSettingsSchema,
	ActionListConversationsSchema,
	ActionListMessagesSchema,
	ActionMarkReadSchema,
	ActionRejectSchema,
	ActionSetSettingsSchema,
	ActionUnblockSchema,
	ServerOptions,
} from '../../types.js';
import {requireAccount, setup} from '../../setup.js';
import {MissivError, validateJSON} from '../../errors.js';
import {
	MAX_PAGE_SIZE,
	memberOf,
	type ResponseGetSettings,
	type ResponseListConversations,
	type ResponseListMessages,
	type ResponseSetSettings,
} from '@missiv/common';
import {Env} from '../../env.js';
import {otherMemberOf, requireMemberAccount} from '../conversation.js';
import {deliverConversation} from '../../delivery.js';
import type {Context} from 'hono';

/**
 * The reads and the status changes of direct messaging (ADR-0006 "API"), every
 * one on a session token: a member's messages by seq, its conversation list
 * from its inbox index, accept, reject (and block), block, unblock, markRead
 * (and its read receipt), and the account's settings in the domain. A status
 * change names the row of one of the account's handles (`handle`, '' by
 * default, ADR-0008). Sends are `/api/messages/send`.
 */
export function getPrivateChatAPI<CustomEnv extends Env>(options: ServerOptions<CustomEnv>) {
	/** the changed inbox rows to the user's own sockets, after the response */
	function changed(c: Context, user: `0x${string}`, key: {domain: string; namespace: string; conversationID: string}) {
		const delivered = deliverConversation(options, c.get('config').stores, user, {
			domain: key.domain,
			namespace: key.namespace,
			conversationID: key.conversationID,
		});
		if (options.waitUntil) {
			options.waitUntil(c, delivered);
		}
	}

	const app = new Hono<{Bindings: CustomEnv}>()
		.use(setup({serverOptions: options}))
		.post('/listMessages', validateJSON(ActionListMessagesSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			requireMemberAccount(action.conversationID, account);
			const page = await c.get('config').stores.conversations.listMessages(account, action, {
				after: action.after,
				before: action.before,
				limit: action.limit ?? MAX_PAGE_SIZE,
			});
			return c.json(page satisfies ResponseListMessages);
		})
		.post('/listConversations', validateJSON(ActionListConversationsSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const page = await c.get('config').stores.inbox.listConversations(account, action, {
				status: action.status,
				handle: action.handle,
				before: action.before,
				limit: action.limit ?? MAX_PAGE_SIZE,
			});
			return c.json(page satisfies ResponseListConversations);
		})
		.post('/accept', validateJSON(ActionAcceptSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const member = memberOf(account, action.handle ?? '');
			otherMemberOf(action.conversationID, member);
			await c.get('config').stores.inbox.accept(member, action);
			changed(c, account, action);
			return c.json({success: true} as const);
		})
		.post('/reject', validateJSON(ActionRejectSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const member = memberOf(account, action.handle ?? '');
			const other = otherMemberOf(action.conversationID, member);
			await c.get('config').stores.inbox.reject(member, action, other, Date.now());
			changed(c, account, action);
			return c.json({success: true} as const);
		})
		.post('/block', validateJSON(ActionBlockSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			if (action.address === account) {
				throw new MissivError('invalid_request', 'an account cannot block itself');
			}
			await c
				.get('config')
				.stores.inbox.block(account, action.domain, {account: action.address, handle: action.handle}, Date.now());
			return c.json({success: true} as const);
		})
		.post('/unblock', validateJSON(ActionUnblockSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			await c
				.get('config')
				.stores.inbox.unblock(account, action.domain, {account: action.address, handle: action.handle});
			return c.json({success: true} as const);
		})
		.post('/markRead', validateJSON(ActionMarkReadSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const member = memberOf(account, action.handle ?? '');
			const other = otherMemberOf(action.conversationID, member);
			await c.get('config').stores.inbox.markRead(member, action, action.seq);
			changed(c, account, action);
			// the other member's row may hold the read receipt now: pushed only where
			// this process holds the sockets, and only when both share read receipts
			// (else the row did not change, and a frame at that moment would tell its
			// timing); between two handles of one account, the one push above has both rows
			if (options.liveInbox && other.account !== account) {
				const inbox = c.get('config').stores.inbox;
				const [mine, theirs] = await Promise.all([
					inbox.getSettings(account, action.domain),
					inbox.getSettings(other.account, action.domain),
				]);
				if (mine.readReceipts && theirs.readReceipts) {
					changed(c, other.account, action);
				}
			}
			return c.json({success: true} as const);
		})
		.post('/getSettings', validateJSON(ActionGetSettingsSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const settings = await c.get('config').stores.inbox.getSettings(account, action.domain);
			return c.json({settings} satisfies ResponseGetSettings);
		})
		.post('/setSettings', validateJSON(ActionSetSettingsSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			const settings = await c.get('config').stores.inbox.setSettings(account, action.domain, {
				readReceipts: action.readReceipts,
			});
			return c.json({settings} satisfies ResponseSetSettings);
		});

	return app;
}
