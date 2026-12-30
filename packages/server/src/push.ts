// A push notification when a direct message arrives, through push-notification-server
// (@push-notification/server): one POST /api/push per recipient, keyed so a retry
// never notifies twice, naming who wrote and nothing of what (a message's content
// is end-to-end encrypted, and the push service is not to see even a clear one).
import {withPushHandoff, type Address, type MissivPushData, type MissivPushHandoff} from '@missiv/common';
import type {Env} from './env.js';

/** A new message for `recipient` as `recipientHandle`, from `sender` as `senderHandle` ('' for none), in a conversation of `domain`. */
export type NewMessageNotification = {
	domain: string;
	namespace: string;
	conversationID: string;
	messageID: string;
	sender: Address;
	senderHandle?: string;
	recipient: Address;
	recipientHandle?: string;
	/** the recipient's app origin, where the notification leads */
	appOrigin?: string;
	/** whether the recipient accepted the conversation (or wrote in it): a message, not a request */
	accepted?: boolean;
};

export type PushNotifier = {
	notify(notification: NewMessageNotification): Promise<void>;
};

/** The idempotency key of a message's push to a recipient. */
export function pushKey(notification: {domain: string; messageID: string; recipient: Address}): string {
	return `missiv:${notification.domain}:${notification.messageID}:${notification.recipient}`;
}

/** `PUSH_TOKENS`: `<domain>=<token>,...`, the token push-notification-server issued for each domain. */
export function parsePushTokens(value: string | undefined): Map<string, string> {
	const tokens = new Map<string, string>();
	for (const entry of (value || '').split(',')) {
		const separator = entry.indexOf('=');
		if (separator > 0) {
			tokens.set(entry.slice(0, separator).trim(), entry.slice(separator + 1).trim());
		}
	}
	return tokens;
}

/**
 * The Declarative Web Push message push-notification-server sends: the sender, never
 * the content. `navigate` is the app's root (never an app route) with the hand-off
 * as its fragment, for browsers where the app's service worker never runs (Safari
 * 18.4+); `data.missiv` is for the service worker where it does.
 */
export function pushMessage(notification: NewMessageNotification) {
	const sender = `${notification.sender.slice(0, 6)}...${notification.sender.slice(-4)}`;
	// key order fixed: the hand-off's encoding is pinned by a test vector
	const handoff: MissivPushHandoff = {
		type: 'message',
		namespace: notification.namespace,
		conversationID: notification.conversationID,
		recipient: notification.recipient,
		recipientHandle: notification.recipientHandle ?? '',
	};
	const data: MissivPushData = {
		type: 'message',
		domain: notification.domain,
		namespace: notification.namespace,
		conversationID: notification.conversationID,
		messageID: notification.messageID,
		sender: notification.sender,
		senderHandle: notification.senderHandle ?? '',
		recipient: notification.recipient,
		recipientHandle: notification.recipientHandle ?? '',
	};
	return {
		web_push: 8030 as const,
		notification: {
			title: 'New message',
			body: `From ${sender}`,
			navigate: withPushHandoff(`${notification.appOrigin || `https://${notification.domain}`}/`, {missiv: handoff}),
			// one notification per conversation: a newer message replaces the older one
			tag: `missiv:${notification.conversationID}`,
			data: {missiv: data},
		},
	};
}

/**
 * How long a push is tried again, from its first try. The last try starts at the end of it.
 *
 * Under a minute on purpose: push-notification-server holds the claim of a push it may have sent
 * for one minute, and answers 409 under the same key meanwhile. So a push whose answer to us was
 * lost is not sent again by a later try. One a push service took without answering that server in 5
 * seconds can be: the notification's `tag` makes the second replace the first.
 */
export const PUSH_RETRY_FOR_MS = 50_000;

/**
 * The same where the work runs after the response (`ServerOptions.waitUntil`): Cloudflare lets it
 * run for up to 30 seconds after the response, so the last try has 5 seconds to finish (3 when the
 * read before the push took its whole 2 seconds, `delivery.ts`).
 * https://developers.cloudflare.com/workers/platform/limits/#duration
 */
export const PUSH_RETRY_FOR_MS_AFTER_RESPONSE = 25_000;

/** How long one try may take: push-notification-server gives a push service 5 seconds. */
const TRY_TIMEOUT_MS = 10_000;

export type HTTPPushNotifierOptions = {
	/** push-notification-server's base URL */
	url: string;
	/** its token per domain */
	tokens: Map<string, string>;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** how long a push is tried again after a failed send (5xx, no answer) or a busy key (409), PUSH_RETRY_FOR_MS by default; with `ServerOptions.waitUntil`, give PUSH_RETRY_FOR_MS_AFTER_RESPONSE */
	retryForMs?: number;
	/** at most this many retries in that time, no limit by default */
	retries?: number;
	/** the wait before the first retry (1 s by default, at least 0.1 s), doubled for each one after */
	retryDelayMs?: number;
	log?: (message: string) => void;
};

/**
 * POST /api/push for each notification. 200 is done; a 5xx (502: a push service
 * failed), no answer, and 409 (the key is being sent) are tried again with the
 * same key, for `retryForMs`, then logged. That outlasts a passing failure, such
 * as the 410 Google's push service can answer for some seconds for a new device.
 * The wait is the longer of our own (1 s, doubled each time) and the answer's
 * `Retry-After`; one that goes past the time left becomes a last try at its end.
 * 401 and 403 are a misconfiguration, logged and never retried. A domain without
 * a token sends nothing, logged once.
 */
export function createHTTPPushNotifier(options: HTTPPushNotifierOptions): PushNotifier {
	const fetchFunction = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const retryForMs = options.retryForMs ?? PUSH_RETRY_FOR_MS;
	const retries = options.retries ?? Infinity;
	const retryDelayMs = Math.max(options.retryDelayMs ?? 1000, 100);
	const log = options.log ?? ((message: string) => console.error(message));
	const endpoint = `${options.url.replace(/\/$/, '')}/api/push`;
	const domainsWithoutToken = new Set<string>();

	return {
		async notify(notification) {
			const token = options.tokens.get(notification.domain);
			if (!token) {
				if (!domainsWithoutToken.has(notification.domain)) {
					domainsWithoutToken.add(notification.domain);
					log(`push: no token for domain ${notification.domain} in PUSH_TOKENS, no push is sent for it`);
				}
				return;
			}
			const key = pushKey(notification);
			const body = JSON.stringify({
				address: notification.recipient,
				domain: notification.domain,
				message: pushMessage(notification),
				// 'high' wakes a phone in deep sleep, which a request from a stranger must not
				urgency: notification.accepted ? 'high' : 'normal',
			});
			const until = Date.now() + retryForMs;
			let waited = 0;
			for (let attempt = 0; ; attempt++) {
				let status: number;
				let retryAfterMs = 0;
				try {
					const response = await fetchFunction(endpoint, {
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							authorization: `Bearer ${token}`,
							'idempotency-key': key,
						},
						body,
						signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
					});
					status = response.status;
					retryAfterMs = (Number(response.headers.get('retry-after')) || 0) * 1000;
				} catch {
					status = 0; // the server could not be reached: as a failed send
				}
				if (status >= 200 && status < 300) {
					return;
				}
				if (status === 401 || status === 403) {
					log(`push: push-notification-server refused the token for ${notification.domain} (${status})`);
					return;
				}
				// the waits count by themselves too, so a `sleep` that does not wait cannot loop
				const left = Math.min(until - Date.now(), retryForMs - waited);
				const mayPass = status === 0 || status === 409 || status >= 500;
				if (!mayPass || attempt >= retries || left < retryDelayMs) {
					log(`push: ${key} not delivered (status ${status}, after ${attempt + 1} attempts)`);
					return;
				}
				const wait = Math.min(Math.max(retryDelayMs * 2 ** attempt, retryAfterMs), left);
				waited += wait;
				await sleep(wait);
			}
		},
	};
}

const notifiers = new Map<string, PushNotifier>();

/**
 * The notifier `PUSH_SERVER_URL` and `PUSH_TOKENS` configure (one per
 * configuration, so "logged once" holds across requests); none when the URL is unset.
 */
export function pushNotifierFromEnv(env: Env, options?: {retryForMs?: number}): PushNotifier | undefined {
	if (!env.PUSH_SERVER_URL) {
		return undefined;
	}
	const id = `${env.PUSH_SERVER_URL}|${env.PUSH_TOKENS || ''}|${options?.retryForMs ?? ''}`;
	let notifier = notifiers.get(id);
	if (!notifier) {
		notifier = createHTTPPushNotifier({
			url: env.PUSH_SERVER_URL,
			tokens: parsePushTokens(env.PUSH_TOKENS),
			retryForMs: options?.retryForMs,
		});
		notifiers.set(id, notifier);
	}
	return notifier;
}
