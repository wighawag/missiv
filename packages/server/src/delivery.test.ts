// What follows an append where the live inbox is routed (cf-worker's Inbox
// objects, `LiveInboxRouter`): the router's objects push their own frames, so
// the server publishes nothing and reads only a pushed recipient's inbox row; the push skip still asks
// the router whether the recipient is online.
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {Address, Message} from '@missiv/common';
import {deliverAppended} from './delivery.js';
import type {NewMessageNotification} from './push.js';
import type {Stores} from './stores/ports.js';
import type {ServerOptions} from './types.js';

const A = `0x${'aa'.repeat(20)}` as Address;
const B = `0x${'bb'.repeat(20)}` as Address;
const message = {
	domain: 'test.com',
	namespace: 'ns',
	conversationID: `${B}.e2,${A}.e1`,
	messageID: '01J',
	seq: 1,
} as Message;

function routed(online: boolean, env: Record<string, string>, rows?: {handle: string; status: string}[]) {
	const notified: NewMessageNotification[] = [];
	const asked: Address[] = [];
	const options = {
		getLiveInboxRouter: () => ({
			async isOnline(_domain: string, user: Address) {
				asked.push(user);
				return online;
			},
			async accept(): Promise<Response> {
				throw new Error('not here');
			},
		}),
		getPushNotifier: () => ({
			async notify(notification: NewMessageNotification) {
				notified.push(notification);
			},
		}),
	} as unknown as ServerOptions<Record<string, string>>;
	// the recipient's inbox rows, a read that fails without `rows`; any other read of the stores would throw
	const reads: unknown[] = [];
	const stores = {
		inbox: {
			async getConversations(user: Address) {
				reads.push(user);
				if (!rows) throw new Error('read');
				return rows;
			},
		},
	} as unknown;
	const run = () =>
		deliverAppended(
			options,
			env,
			stores as Stores,
			{
				status: 'appended',
				message,
				pushTo: [{address: B, handle: 'e2', appOrigin: 'https://test.com'}],
				pendingInboxUpdates: [],
			},
			{sender: {account: A, handle: 'e1'}, recipient: {account: B, handle: 'e2'}},
		);
	return {run, notified, asked, reads};
}

describe('deliverAppended with a routed live inbox', () => {
	it('publishes nothing itself and pushes the recipient', async () => {
		const {run, notified, asked} = routed(true, {}, []);
		await run();
		expect(notified.map((n) => n.recipient)).toEqual([B]);
		// the handles, for the app to open the right thread (ADR-0008)
		expect(notified.map((n) => [n.senderHandle, n.recipientHandle])).toEqual([['e1', 'e2']]);
		expect(asked).toEqual([]);
	});

	it('says whether the recipient accepted it, as the handle the message is for; not when that cannot be read', async () => {
		const accepted = async (rows?: {handle: string; status: string}[]) => {
			const {run, notified, reads} = routed(false, {}, rows);
			await run();
			expect(reads).toEqual([B]);
			return notified.map((n) => n.accepted);
		};
		expect(await accepted([{handle: 'e2', status: 'accepted'}])).toEqual([true]);
		expect(await accepted([{handle: 'e2', status: 'unaccepted'}])).toEqual([false]);
		expect(await accepted([{handle: 'other', status: 'accepted'}])).toEqual([false]);
		expect(await accepted([])).toEqual([false]);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await accepted(undefined)).toEqual([false]);
		expect(logged).toHaveBeenCalledOnce();
		logged.mockRestore();
	});

	it('pushes all the same when that read does not answer', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const never = {then: () => {}} as never;
		const {run, notified} = routed(false, {}, never);
		const delivered = run();
		await vi.advanceTimersByTimeAsync(1999);
		expect(notified).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(notified.map((n) => n.accepted)).toEqual([false]);
		logged.mockRestore();
		vi.useRealTimers();
	});

	it('with PUSH_SKIP_WHEN_ONLINE, asks the router and skips an online recipient', async () => {
		const online = routed(true, {PUSH_SKIP_WHEN_ONLINE: 'true'}, []);
		await online.run();
		expect(online.asked).toEqual([B]);
		expect(online.notified).toEqual([]);
		const offline = routed(false, {PUSH_SKIP_WHEN_ONLINE: 'true'}, []);
		await offline.run();
		expect(offline.notified.map((n) => n.recipient)).toEqual([B]);
	});
});

describe('the push while the push server fails', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	/** When the tries happen, in seconds, with `waitUntil` given or not. */
	async function tries(platform: Partial<ServerOptions<Record<string, string>>>) {
		vi.useFakeTimers({toFake: ['Date', 'setTimeout'], now: 0});
		const at: number[] = [];
		vi.stubGlobal('fetch', async () => {
			at.push(Date.now() / 1000);
			return new Response('{}', {status: 502});
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const delivered = deliverAppended(
			platform as ServerOptions<Record<string, string>>,
			{PUSH_SERVER_URL: 'https://push.example', PUSH_TOKENS: 'test.com=secret'},
			{inbox: {getConversations: async () => []}} as unknown as Stores,
			{
				status: 'appended',
				message,
				pushTo: [{address: B, handle: '', appOrigin: 'https://test.com'}],
				pendingInboxUpdates: [],
			},
			{sender: {account: A, handle: ''}, recipient: {account: B, handle: ''}},
		);
		await vi.advanceTimersByTimeAsync(120_000);
		await delivered;
		vi.mocked(console.error).mockRestore();
		vi.useRealTimers();
		return at;
	}

	it('is tried within what waitUntil allows after the response, longer where nothing ends it', async () => {
		expect(await tries({waitUntil: () => {}})).toEqual([0, 1, 3, 7, 15, 25]);
		expect(await tries({})).toEqual([0, 1, 3, 7, 15, 31, 50]);
	});
});
