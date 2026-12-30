import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	createHTTPPushNotifier,
	parsePushTokens,
	pushKey,
	pushMessage,
	PUSH_RETRY_FOR_MS,
	PUSH_RETRY_FOR_MS_AFTER_RESPONSE,
	type NewMessageNotification,
} from './push.js';

const notification: NewMessageNotification = {
	domain: 'test.com',
	namespace: '',
	conversationID: '0xconv',
	messageID: '01JABCDEF',
	sender: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
	senderHandle: 'e1',
	recipient: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
	recipientHandle: 'e2',
	appOrigin: 'https://test.com',
};

function recordingFetch(statuses: number[]) {
	const calls: {url: string; init: RequestInit}[] = [];
	const fetch = (async (url: string, init: RequestInit) => {
		calls.push({url, init});
		const status = statuses[Math.min(calls.length - 1, statuses.length - 1)];
		return new Response('{}', {status});
	}) as unknown as typeof globalThis.fetch;
	return {calls, fetch};
}

function notifier(statuses: number[], tokens = 'test.com=secret') {
	const {calls, fetch} = recordingFetch(statuses);
	const logs: string[] = [];
	const n = createHTTPPushNotifier({
		url: 'https://push.example/',
		tokens: parsePushTokens(tokens),
		fetch,
		sleep: async () => {},
		retries: 2,
		log: (m) => logs.push(m),
	});
	return {n, calls, logs};
}

describe('the message of a push', () => {
	it('is pinned: the sender and never the content, the root plus the hand-off, the conversation tag, data.missiv', () => {
		expect(pushMessage(notification)).toStrictEqual({
			web_push: 8030,
			notification: {
				title: 'New message',
				body: 'From 0xaaaa...aaaa',
				// {"missiv":{"type":"message","namespace":"","conversationID":"0xconv","recipient":"0xbbbb...bbbb","recipientHandle":"e2"}}
				navigate:
					'https://test.com/#push-handoff=eyJtaXNzaXYiOnsidHlwZSI6Im1lc3NhZ2UiLCJuYW1lc3BhY2UiOiIiLCJjb252ZXJzYXRpb25JRCI6IjB4Y29udiIsInJlY2lwaWVudCI6IjB4YmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYiIsInJlY2lwaWVudEhhbmRsZSI6ImUyIn19',
				tag: 'missiv:0xconv',
				data: {
					missiv: {
						type: 'message',
						domain: 'test.com',
						namespace: '',
						conversationID: '0xconv',
						messageID: '01JABCDEF',
						sender: notification.sender,
						senderHandle: 'e1',
						recipient: notification.recipient,
						recipientHandle: 'e2',
					},
				},
			},
		});
	});

	it('leads to the domain when the recipient has no app origin', () => {
		const {appOrigin, ...withoutOrigin} = notification;
		expect(pushMessage(withoutOrigin).notification.navigate).toMatch(/^https:\/\/test\.com\/#push-handoff=/);
	});

	// push-notification-server refuses a message over 2,797 bytes (413, since its 0.6.0):
	// the schema limits in @missiv/common keep one of ASCII values under it.
	const size = (n: NewMessageNotification) => new TextEncoder().encode(JSON.stringify(pushMessage(n))).length;
	const longest: NewMessageNotification = {
		...notification,
		domain: 'd'.repeat(253),
		namespace: 'n'.repeat(64),
		conversationID: 'c'.repeat(256),
		messageID: '01JABCDEFGHJKMNPQRSTVWXYZ0',
		senderHandle: 'h'.repeat(64),
		recipientHandle: 'h'.repeat(64),
		appOrigin: 'o'.repeat(300),
	};

	it('stays within 2797 bytes with every field at its schema maximum', () => {
		expect(size(longest)).toBeLessThanOrEqual(2797);
	});

	it('stays under 3500 bytes with a namespace JSON escapes as \\uXXXX', () => {
		expect(size({...longest, namespace: '\u0001'.repeat(64)})).toBeLessThan(3500);
	});
});

describe('the push of a new message', () => {
	it('is one POST /api/push with the domain token, the idempotency key and no content', async () => {
		const {n, calls} = notifier([200]);
		await n.notify(notification);
		expect(calls.length).toBe(1);
		expect(calls[0].url).toBe('https://push.example/api/push');
		const headers = calls[0].init.headers as Record<string, string>;
		expect(headers.authorization).toBe('Bearer secret');
		expect(headers['idempotency-key']).toBe(`missiv:test.com:01JABCDEF:${notification.recipient}`);
		const body = JSON.parse(calls[0].init.body as string);
		expect(body.address).toBe(notification.recipient);
		expect(body.domain).toBe('test.com');
		expect(body.message).toEqual(pushMessage(notification));
	});

	it('wakes a sleeping phone for a conversation the recipient accepted, not for a request', async () => {
		for (const [accepted, urgency] of [
			[true, 'high'],
			[false, 'normal'],
			[undefined, 'normal'],
		] as const) {
			const {n, calls} = notifier([200]);
			await n.notify({...notification, accepted});
			expect(JSON.parse(calls[0].init.body as string).urgency).toBe(urgency);
		}
	});

	it('retries a failed send (502) with the same key', async () => {
		const {n, calls} = notifier([502, 200]);
		await n.notify(notification);
		expect(calls.length).toBe(2);
		const keys = calls.map((call) => (call.init.headers as Record<string, string>)['idempotency-key']);
		expect(new Set(keys)).toEqual(new Set([pushKey(notification)]));
	});

	it('retries a busy key (409), bounded, then logs', async () => {
		const {n, calls, logs} = notifier([409]);
		await n.notify(notification);
		expect(calls.length).toBe(3);
		expect(logs.length).toBe(1);
	});

	describe('how long it is tried again', () => {
		// the clock moves only by the waits, and by what each answer takes
		beforeEach(() => {
			vi.useFakeTimers({toFake: ['Date']});
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		type Answer = {status: number; retryAfter?: number; takesMs?: number};
		async function tries(answer: (atMs: number) => Answer, options: {retryForMs?: number} = {}) {
			vi.setSystemTime(0);
			const at: number[] = [];
			const logs: string[] = [];
			const n = createHTTPPushNotifier({
				url: 'https://push.example',
				tokens: parsePushTokens('test.com=secret'),
				fetch: (async () => {
					at.push(Date.now() / 1000);
					const {status, retryAfter, takesMs} = answer(Date.now());
					vi.setSystemTime(Date.now() + (takesMs ?? 0));
					if (status === 0) {
						throw new TypeError('no answer');
					}
					return new Response('{}', {status, headers: retryAfter ? {'retry-after': String(retryAfter)} : {}});
				}) as typeof fetch,
				sleep: async (ms) => {
					vi.setSystemTime(Date.now() + ms);
				},
				log: (m) => logs.push(m),
				...options,
			});
			await n.notify(notification);
			return {at, logs};
		}
		const failingFor = (seconds: number) => (atMs: number) => ({status: atMs < seconds * 1000 ? 502 : 200});

		it('outlasts 20 seconds of failures, on Cloudflare too', async () => {
			expect(await tries(failingFor(20))).toEqual({at: [0, 1, 3, 7, 15, 31], logs: []});
			expect(await tries(failingFor(20), {retryForMs: PUSH_RETRY_FOR_MS_AFTER_RESPONSE})).toEqual({
				at: [0, 1, 3, 7, 15, 25],
				logs: [],
			});
		});

		it('ends with a last try at the end of its time, then logs', async () => {
			for (const status of [502, 409, 0]) {
				const {at, logs} = await tries(() => ({status}));
				expect(at).toEqual([0, 1, 3, 7, 15, 31, 50]);
				expect(logs).toHaveLength(1);
				expect(logs[0]).toMatch(new RegExp(`not delivered \\(status ${status}, after 7 attempts\\)`));
			}
		});

		it('counts what the answers take: the last try starts within the time', async () => {
			const {at} = await tries(() => ({status: 502, takesMs: 5000}), {retryForMs: PUSH_RETRY_FOR_MS_AFTER_RESPONSE});
			expect(at).toEqual([0, 6, 13, 22]);
		});

		it('waits the longer of Retry-After and its own wait, and tries once more at the end when that goes past it', async () => {
			const asking = (retryAfter: number) => () => ({status: 502, retryAfter});
			expect((await tries(asking(30))).at).toEqual([0, 30, 50]);
			expect((await tries(asking(2))).at).toEqual([0, 2, 4, 8, 16, 32, 50]);
			expect((await tries(asking(3600))).at).toEqual([0, 50]);
			expect((await tries(asking(30), {retryForMs: PUSH_RETRY_FOR_MS_AFTER_RESPONSE})).at).toEqual([0, 25]);
		});

		it('stays under the minute push-notification-server holds a claim, a try of 10 s included, and under the 30 s of waitUntil', () => {
			expect(PUSH_RETRY_FOR_MS + 10_000).toBeLessThanOrEqual(60_000);
			expect(PUSH_RETRY_FOR_MS_AFTER_RESPONSE).toBeLessThanOrEqual(25_000);
		});
	});

	it('ends a try that gets no answer after 10 seconds, and tries again', async () => {
		const timeouts: number[] = [];
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			timeouts.push(ms);
			return timeouts.length === 1 ? AbortSignal.abort(new Error('timed out')) : new AbortController().signal;
		});
		const n = createHTTPPushNotifier({
			url: 'https://push.example',
			tokens: parsePushTokens('test.com=secret'),
			// a server that never answers the first try
			fetch: ((_url: string, {signal}: RequestInit) =>
				signal!.aborted ? Promise.reject(signal!.reason) : Promise.resolve(new Response('{}'))) as typeof fetch,
			sleep: async () => {},
		});
		await n.notify(notification);
		timeout.mockRestore();
		expect(timeouts).toEqual([10_000, 10_000]);
	});

	it('stops even when its waits do not wait', async () => {
		const {calls, fetch} = recordingFetch([502]);
		await createHTTPPushNotifier({
			url: 'https://push.example',
			tokens: parsePushTokens('test.com=secret'),
			fetch,
			sleep: async () => {},
			retryDelayMs: 0,
			log: () => {},
		}).notify(notification);
		// 0.1 s doubled: nine waits are 51 s
		expect(calls).toHaveLength(10);
	});

	it('never retries a refused token', async () => {
		const {n, calls, logs} = notifier([403]);
		await n.notify(notification);
		expect(calls.length).toBe(1);
		expect(logs[0]).toMatch(/refused the token/);
	});

	it('sends nothing for a domain without a token, and logs that once', async () => {
		const {n, calls, logs} = notifier([200], 'other.com=x');
		await n.notify(notification);
		await n.notify({...notification, messageID: 'another'});
		expect(calls.length).toBe(0);
		expect(logs.length).toBe(1);
	});

	it('never retries a refused request (400)', async () => {
		const {n, calls, logs} = notifier([400]);
		await n.notify(notification);
		expect(calls.length).toBe(1);
		expect(logs.length).toBe(1);
	});

	it('parses PUSH_TOKENS', () => {
		expect([...parsePushTokens(' a.com=1, b.com = 2,broken,')]).toEqual([
			['a.com', '1'],
			['b.com', '2'],
		]);
	});
});
