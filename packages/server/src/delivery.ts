// What follows a stored message or a changed inbox row: the live frames to the
// members' open sockets (`LiveInbox`, ADR-0006 "Live channel") and the Web Push
// to its recipient. Run after the response (`waitUntil` where the platform has
// one); a failure is logged, never the send's.
import type {Address, InboxServerFrame, Member, Message} from '@missiv/common';
import type {Env} from './env.js';
import {pushNotifierFromEnv, PUSH_RETRY_FOR_MS_AFTER_RESPONSE} from './push.js';
import type {AppendResult, ConversationKey, LiveInbox, Stores} from './stores/ports.js';
import type {ServerOptions} from './types.js';

/**
 * The frames of one account after a change: the message (if any) and its inbox
 * rows of the conversation (one per handle it is a member as), read only when
 * it is online.
 */
async function framesOf(
	stores: Stores,
	live: LiveInbox,
	user: Address,
	key: ConversationKey,
	message?: Message,
): Promise<InboxServerFrame[]> {
	if (!(await live.isOnline(key.domain, user))) {
		return [];
	}
	const frames: InboxServerFrame[] = message ? [{type: 'message', message}] : [];
	for (const conversation of await stores.inbox.getConversations(user, key)) {
		frames.push({type: 'conversation', conversation});
	}
	return frames;
}

/** How long a push waits for the read of its recipient's inbox row: `waitUntil` leaves little room beside the tries. */
const STATUS_READ_TIMEOUT_MS = 2000;

/**
 * Whether the recipient accepted the conversation, as the member the message is
 * for (sending in it accepts it). False when it cannot be read within
 * STATUS_READ_TIMEOUT_MS: the push then goes out as a request's, without waking
 * a sleeping phone.
 */
async function isAccepted(stores: Stores, key: ConversationKey, recipient: Address, handle: string): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tooLong = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('no answer in time')), STATUS_READ_TIMEOUT_MS);
	});
	try {
		const rows = await Promise.race([stores.inbox.getConversations(recipient, key), tooLong]);
		return rows.some((row) => row.handle === handle && row.status === 'accepted');
	} catch (err) {
		console.error(`delivery: the status of a conversation could not be read`, err);
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * After an append: the message and each member's inbox row to the members'
 * sockets (the sender's included, for its other devices; not the account it is
 * hidden from; once to an account that is both members, two of its handles),
 * then the push to each `pushTo` recipient, unless
 * `PUSH_SKIP_WHEN_ONLINE` is `true` and the recipient has a socket open in the
 * domain. An inbox row is read for a member who is online, and for a recipient
 * who is pushed (whether they accepted the conversation decides the urgency).
 */
export async function deliverAppended<CustomEnv extends Env>(
	options: ServerOptions<CustomEnv>,
	env: CustomEnv,
	stores: Stores,
	result: Extract<AppendResult, {status: 'appended'}>,
	members: {sender: Member; recipient: Member},
): Promise<void> {
	const {message} = result;
	// the frames are this process's to publish only where it holds the sockets; a
	// routed live inbox (cf-worker's Inbox objects) pushes its own on each update
	const live = options.liveInbox;
	const online = live ?? options.getLiveInboxRouter?.(env);
	const tasks: Promise<unknown>[] = [];
	if (live) {
		const to = new Set<Address>([members.sender.account]);
		if (result.hiddenFrom !== members.recipient.account) {
			to.add(members.recipient.account);
		}
		for (const user of to) {
			tasks.push(
				framesOf(stores, live, user, message, message).then((frames) =>
					frames.length > 0 ? live.publish(message.domain, user, frames) : undefined,
				),
			);
		}
	}

	const notifier = options.getPushNotifier
		? options.getPushNotifier(env)
		: pushNotifierFromEnv(env, options.waitUntil && {retryForMs: PUSH_RETRY_FOR_MS_AFTER_RESPONSE});
	if (notifier) {
		const skipOnline = env.PUSH_SKIP_WHEN_ONLINE === 'true' && !!online;
		for (const to of result.pushTo) {
			tasks.push(
				(async () => {
					if (skipOnline && (await online!.isOnline(message.domain, to.address))) {
						return;
					}
					await notifier.notify({
						domain: message.domain,
						namespace: message.namespace,
						conversationID: message.conversationID,
						messageID: message.messageID,
						sender: members.sender.account,
						senderHandle: members.sender.handle,
						recipient: to.address,
						recipientHandle: to.handle,
						appOrigin: to.appOrigin,
						accepted: await isAccepted(stores, message, to.address, to.handle),
					});
				})(),
			);
		}
	}
	const settled = await Promise.allSettled(tasks);
	for (const outcome of settled) {
		if (outcome.status === 'rejected') {
			console.error(`delivery failed`, outcome.reason);
		}
	}
}

/**
 * After `accept`, `reject` or `markRead`: the user's inbox row to its own
 * sockets (its other devices, its other stores), where this process holds them
 * (a routed live inbox pushes its own).
 */
export async function deliverConversation<CustomEnv extends Env>(
	options: ServerOptions<CustomEnv>,
	stores: Stores,
	user: Address,
	key: ConversationKey,
): Promise<void> {
	const live = options.liveInbox;
	if (!live) {
		return;
	}
	try {
		const frames = await framesOf(stores, live, user, {
			domain: key.domain,
			namespace: key.namespace,
			conversationID: key.conversationID,
		});
		if (frames.length > 0) {
			await live.publish(key.domain, user, frames);
		}
	} catch (err) {
		console.error(`delivery failed`, err);
	}
}
