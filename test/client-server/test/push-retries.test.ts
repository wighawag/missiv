// The push of a new message against the real push-notification-server (its Node.js platform in
// process, @push-notification/cli), whose push service is scripted: it answers 410 for the first
// seconds, as Google's was seen to do for a new device. No port, no network, and no waiting: the
// clock (Date) moves by the waits alone.
import {createHash} from 'node:crypto';
import {createNodeServer} from '@push-notification/cli';
import {createHTTPPushNotifier, PUSH_RETRY_FOR_MS_AFTER_RESPONSE} from '@missiv/server';
import {REQUEST_SIGNATURE_HEADER, signRequest} from 'delegated-identity';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createUser, publicOf, type TestUser} from './setup.js';

const DOMAIN = 'test.com';
const TOKEN = 'the token of missiv';
const START = Date.UTC(2026, 11, 30);

/** Two devices of `user`: a phone just registered, whose push service refuses it at first, and a laptop. */
async function pushServer(user: TestUser, phoneAnswers: (sinceMs: number) => number) {
	const sent: {device: string; at: number}[] = [];
	const app = await createNodeServer({
		db: ':memory:',
		env: {
			VAPID_PUBLIC_KEY: 'unused',
			VAPID_PRIVATE_KEY: 'unused',
			PUSH_TOKENS: `missiv@${DOMAIN}:${createHash('sha256').update(TOKEN).digest('hex')}`,
		},
		getPushSender: () => async (subscription) => {
			const device = subscription.endpoint.split('/').pop()!;
			const status = device === 'phone' ? phoneAnswers(Date.now() - START) : 201;
			if (status === 201) {
				sent.push({device, at: (Date.now() - START) / 1000});
			}
			return {ok: status === 201, status};
		},
	});
	for (const device of ['phone', 'laptop']) {
		const body = JSON.stringify({
			address: user.address,
			domain: DOMAIN,
			subscription: {endpoint: `https://push.invalid/${device}`, expirationTime: null, keys: {p256dh: 'p', auth: 'a'}},
			keySet: publicOf(user.keySet),
			ownershipSignature: user.ownershipSignature,
		});
		const signature = await signRequest(
			{serverOrigin: 'http://localhost', method: 'POST', path: '/api/register', body},
			user.keySet.signing.privateKey,
		);
		const headers = {'content-type': 'application/json', [REQUEST_SIGNATURE_HEADER]: signature};
		const response = await app.request('/api/register', {method: 'POST', headers, body});
		expect(response.status, await response.clone().text()).toBe(200);
	}
	return {app, sent};
}

describe('a push to a device its push service refuses at first', () => {
	let user: TestUser;
	const logs: string[] = [];

	beforeEach(async () => {
		vi.useFakeTimers({toFake: ['Date'], now: START});
		user = await createUser();
		logs.length = 0;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function notify(fetch: typeof globalThis.fetch, retryForMs?: number) {
		return createHTTPPushNotifier({
			url: 'http://localhost',
			tokens: new Map([[DOMAIN, TOKEN]]),
			fetch,
			sleep: async (ms) => {
				vi.setSystemTime(Date.now() + ms);
			},
			log: (message) => logs.push(message),
			retryForMs,
		}).notify({
			domain: DOMAIN,
			namespace: '',
			conversationID: 'conversation',
			messageID: '01JABCDEF',
			sender: `0x${'aa'.repeat(20)}`,
			recipient: user.address,
		});
	}

	it('410 for 20 seconds: each device is notified once, on Cloudflare too', async () => {
		for (const [retryForMs, at] of [
			[undefined, 31],
			[PUSH_RETRY_FOR_MS_AFTER_RESPONSE, 25],
		] as const) {
			vi.setSystemTime(START);
			const {app, sent} = await pushServer(user, (sinceMs) => (sinceMs < 20_000 ? 410 : 201));
			await notify(app.request as never, retryForMs);
			expect(sent).toEqual([
				{device: 'laptop', at: 0},
				{device: 'phone', at},
			]);
		}
		expect(logs).toEqual([]);
	});

	it('an answer lost after the push was sent: the next try sends nothing again', async () => {
		const {app, sent} = await pushServer(user, () => 201);
		let calls = 0;
		await notify((async (...request: Parameters<typeof app.request>) => {
			const response = await app.request(...request);
			if (calls++ === 0) {
				throw new TypeError('the connection was lost');
			}
			return response;
		}) as never);
		expect(calls).toBe(2);
		expect(sent.map(({device}) => device).sort()).toEqual(['laptop', 'phone']);
		expect(logs).toEqual([]);
	});
});
