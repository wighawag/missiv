// The identity chain (ADR-0007): an account whose authority is code (a Safe, a
// post-quantum account) proves its key set by ERC-1271 on the ONE chain its app
// origin is configured with (IDENTITY_CHAINS on the server, `identity` on the
// client), never one a client or the server names. Without a configured chain
// missiv behaves as it always did (wallet accounts only). Over a scripted chain
// on a loopback port (`fake-chain.ts`) with delegated-identity's real JSON-RPC
// reader and verifier.
import {describe, it, expect, beforeAll, afterAll, beforeEach} from 'vitest';
import {
	createVerificationCache,
	deriveKeySet,
	jsonRpcChainReader,
	keySetRef,
	originPublicKeyPublicationMessage,
	type KeySet,
} from 'delegated-identity';
import {concat, encodeAbiParameters, zeroAddress, type Hex} from 'viem';
import {generatePrivateKey, privateKeyToAccount} from 'viem/accounts';
import type {Message, RegisteredKeySet} from '@missiv/common';
import {
	IdentityChainUnavailableError,
	MissivAPIError,
	openMessage,
	verifyDomainUser,
	type IdentityOptions,
} from '@missiv/client';
import {
	APP_ORIGIN,
	conversationIDOf,
	createHarness,
	createUser,
	DOMAIN,
	publicOf,
	type Harness,
	type TestUser,
} from './setup.js';
import {startFakeChain, type FakeChain} from './fake-chain.js';

let chain: FakeChain;

beforeAll(async () => {
	chain = await startFakeChain();
});

afterAll(async () => {
	await chain.close();
});

beforeEach(() => {
	chain.state.down = false;
	chain.state.archive = true;
	chain.state.failGetCode = false;
	chain.state.answersChainId = chain.state.chainId;
});

/** the server's env for an identity chain on the fake chain, nothing cached (each test sees the chain as it is) */
function chainEnv(extra: Record<string, string> = {}) {
	return {
		IDENTITY_CHAINS: `${DOMAIN}=${chain.state.chainId}@${chain.url}`,
		IDENTITY_PROOF_TTL_SECONDS: '0',
		IDENTITY_CODE_TTL_SECONDS: '0',
		IDENTITY_REFUSAL_TTL_SECONDS: '0',
		...extra,
	};
}

/** the client's identity chain: the same chain, nothing cached */
function clientIdentity(): IdentityOptions {
	return {
		chain: jsonRpcChainReader({url: chain.url, chainId: Number(chain.state.chainId)}),
		cache: createVerificationCache({codeTtlMs: 0, positiveTtlMs: 0, negativeTtlMs: 0}),
	};
}

async function register(
	h: Harness,
	user: TestUser,
	ownershipSignature = user.ownershipSignature,
	keySet: KeySet = user.keySet,
	appOrigin = APP_ORIGIN,
) {
	await h.setupDatabase();
	return h.api.register(
		{
			type: 'register',
			domain: DOMAIN,
			appOrigin,
			address: user.address,
			keySet: publicOf(keySet),
			ownershipSignature,
		},
		{privateKey: keySet.signing.privateKey},
	);
}

async function keySetOf(h: Harness, user: TestUser) {
	return (await h.api.getKeySet({type: 'getKeySet', domain: DOMAIN, keyRef: user.keyRef})).keySet;
}

function openSession(h: Harness, user: TestUser) {
	return h.api.openSession({domain: DOMAIN}, {privateKey: user.keySet.signing.privateKey});
}

describe('without an identity chain (every deployment that configures none)', () => {
	it('registers a wallet account as before, and refuses a contract account', async () => {
		const h = createHarness();
		const [A, S] = [await createUser(), await chain.createContractUser()];
		const calls = chain.state.calls.length;
		await h.register(A);
		await expect(register(h, S)).rejects.toMatchObject({status: 403, code: 'forbidden'});
		expect((await keySetOf(h, A))?.verifiedAtBlock).toBeUndefined();
		expect(chain.state.calls.length).toBe(calls);
	});

	it("the client without the app's chain does not verify a contract account", async () => {
		const h = createHarness(chainEnv());
		const S = await chain.createContractUser();
		await register(h, S);
		const {domainUser} = await h.api.getDomainUser({type: 'getDomainUser', domain: DOMAIN, address: S.address});
		expect(await verifyDomainUser(domainUser!, {address: S.address, domain: DOMAIN})).toBe(false);
		expect(await verifyDomainUser(domainUser!, {address: S.address, domain: DOMAIN}, clientIdentity())).toBe(true);
	});
});

describe('registration with an identity chain', () => {
	let h: Harness;
	beforeEach(() => {
		h = createHarness(chainEnv());
	});

	it('registers a wallet account as before, by ecrecover', async () => {
		const A = await createUser();
		await h.register(A);
		expect((await keySetOf(h, A))?.verifiedAtBlock).toBeUndefined();
	});

	it('registers a contract account its code accepts, recording the block it was checked at', async () => {
		const S = await chain.createContractUser();
		expect(await register(h, S)).toMatchObject({ok: true});
		expect((await keySetOf(h, S))?.verifiedAtBlock).toBe(Number(chain.state.block));
	});

	it("refuses a proof the account's code does not accept (403), and a wallet signature for it", async () => {
		const S = await chain.createContractUser();
		const stranger = await createUser();
		await expect(register(h, S, await stranger.signPublication(S.keySet))).rejects.toMatchObject({
			status: 403,
			code: 'forbidden',
		});
	});

	it('checks every origin of the domain on its chain: an account that moved to code cannot use its old key through another origin', async () => {
		const walletKey = generatePrivateKey();
		const S = await chain.createContractUser({walletKey});
		const wallet = privateKeyToAccount(walletKey);
		const origin = 'http://test.com';
		const oldKeyProof = (await wallet.signMessage({
			message: originPublicKeyPublicationMessage(origin, S.keySet),
		})) as `0x${string}`;
		await expect(register(h, S, oldKeyProof, S.keySet, origin)).rejects.toMatchObject({status: 403});
		// its code decides there too
		expect(await register(h, S, await S.signPublication(S.keySet, origin), S.keySet, origin)).toMatchObject({ok: true});
		expect((await keySetOf(h, S))?.verifiedAtBlock).toBe(Number(chain.state.block));
	});

	it('registers a long signature (opaque bytes: a multi-owner or post-quantum one)', async () => {
		const S = await chain.createContractUser();
		const long = `${S.ownershipSignature}${'00'.repeat(1500)}` as `0x${string}`;
		expect(await register(h, S, long)).toMatchObject({ok: true});
		expect((await keySetOf(h, S))?.ownershipSignature).toBe(long);
	});

	it('answers 503 unavailable, never 403, when the chain cannot be read, and registers once it can', async () => {
		const S = await chain.createContractUser();
		chain.state.down = true;
		const refused = await register(h, S).catch((e) => e);
		expect(refused).toBeInstanceOf(MissivAPIError);
		expect(refused).toMatchObject({status: 503, code: 'unavailable'});
		chain.state.down = false;
		expect(await register(h, S)).toMatchObject({ok: true});
	});

	it('answers 503 when the RPC is on another chain than the one configured', async () => {
		const other = await startFakeChain({chainId: 5});
		try {
			const h = createHarness(chainEnv({IDENTITY_CHAINS: `${DOMAIN}=31337@${other.url}`}));
			const S = await chain.createContractUser();
			await expect(register(h, S)).rejects.toMatchObject({status: 503, code: 'unavailable'});
		} finally {
			await other.close();
		}
	});

	it('takes the RPC of `<domain>=<chainId>` from CHAIN_<chainId>, and answers 503 without one', async () => {
		const S = await chain.createContractUser();
		const named = createHarness(
			chainEnv({IDENTITY_CHAINS: `${DOMAIN}=${chain.state.chainId}`, [`CHAIN_${chain.state.chainId}`]: chain.url}),
		);
		expect(await register(named, S)).toMatchObject({ok: true});
		const unset = createHarness(chainEnv({IDENTITY_CHAINS: `${DOMAIN}=${chain.state.chainId}`}));
		const T = await chain.createContractUser();
		await expect(register(unset, T)).rejects.toMatchObject({status: 503, code: 'unavailable'});
	});
});

describe('the ecdsa-rejected policy', () => {
	it('refuses a wallet in a domain without a chain, its earlier registration included', async () => {
		const h = createHarness();
		const A = await createUser();
		await h.register(A);
		await openSession(h, A);
		// the protocol deactivated ECDSA: the operator flips the policy (another domain has a chain)
		Object.assign(h.env, {
			IDENTITY_POLICY: 'ecdsa-rejected',
			IDENTITY_CHAINS: `other.example=${chain.state.chainId}@${chain.url}`,
		});
		await expect(openSession(h, A)).rejects.toMatchObject({status: 403, code: 'forbidden'});
		const B = await createUser();
		await expect(h.register(B)).rejects.toMatchObject({status: 403, code: 'forbidden'});
	});
});

describe('a session of a contract account', () => {
	it('is opened while its code accepts the key set, refused once it does not', async () => {
		const h = createHarness(chainEnv());
		const S = await chain.createContractUser();
		await register(h, S);
		const registeredAt = (await keySetOf(h, S))!.verifiedAtBlock!;
		chain.mine();
		await openSession(h, S);
		// checked again at the session's opening: the later block is recorded
		expect((await keySetOf(h, S))?.verifiedAtBlock).toBe(registeredAt + 1);

		S.rotate();
		await expect(openSession(h, S)).rejects.toMatchObject({status: 403, code: 'forbidden'});
		// the recorded block stays the last one the code accepted it at
		expect((await keySetOf(h, S))?.verifiedAtBlock).toBe(registeredAt + 1);
	});

	it('answers 503 when the chain cannot be read', async () => {
		const h = createHarness(chainEnv());
		const S = await chain.createContractUser();
		await register(h, S);
		chain.state.down = true;
		await expect(openSession(h, S)).rejects.toMatchObject({status: 503, code: 'unavailable'});
		chain.state.down = false;
		await openSession(h, S);
	});
});

describe('the reader of a contract account', () => {
	let h: Harness;
	let B: TestUser;
	beforeEach(async () => {
		h = createHarness(chainEnv());
		B = await createUser();
		await h.register(B);
	});

	const reader = (user: TestUser) => ({address: user.address, domain: DOMAIN, keySet: user.keySet});

	async function sent(S: TestUser, content: string) {
		await register(h, S);
		const conversationID = conversationIDOf([S.address, B.address]);
		await h.send({from: S, to: B, content, scheme: 'pairwise-v1'});
		const [message] = await h.messages(B, conversationID);
		return message;
	}

	it('shows its message as verified while its code accepts the key set', async () => {
		const S = await chain.createContractUser();
		const message = await sent(S, 'from a Safe');
		const opened = await openMessage(message, reader(B), h.api, clientIdentity());
		expect(opened).toMatchObject({content: 'from a Safe'});
		expect(opened.senderKeyRevoked).toBeUndefined();
		// without the app's chain, a contract account is not verified
		expect((await openMessage(message, reader(B), h.api)).error?.code).toBe('unverified');
	});

	it('shows it "authorized at block B, revoked since" once the key set is rotated out, proven on the chain', async () => {
		const S = await chain.createContractUser();
		const message = await sent(S, 'before the rotation');
		const B_ = (await keySetOf(h, S))!.verifiedAtBlock!;
		S.rotate();
		chain.mine();
		const opened = await openMessage(message, reader(B), h.api, clientIdentity());
		expect(opened).toMatchObject({content: 'before the rotation', senderKeyRevoked: {authorizedAtBlock: B_}});
	});

	it('falls back to the weaker marker when the chain cannot read the old block (no archive node)', async () => {
		const S = await chain.createContractUser();
		const message = await sent(S, 'pruned');
		S.rotate();
		chain.mine();
		chain.state.archive = false;
		const opened = await openMessage(message, reader(B), h.api, clientIdentity());
		expect(opened).toMatchObject({content: 'pruned', senderKeyRevoked: {}});
		expect(opened.senderKeyRevoked?.authorizedAtBlock).toBeUndefined();
	});

	it('throws, as an unreachable server, when the chain cannot be read now: not a verdict', async () => {
		const S = await chain.createContractUser();
		const message = await sent(S, 'later');
		chain.state.down = true;
		await expect(openMessage(message, reader(B), h.api, clientIdentity())).rejects.toBeInstanceOf(
			IdentityChainUnavailableError,
		);
		const {domainUser} = await h.api.getDomainUser({type: 'getDomainUser', domain: DOMAIN, address: S.address});
		await expect(
			verifyDomainUser(domainUser!, {address: S.address, domain: DOMAIN}, clientIdentity()),
		).rejects.toBeInstanceOf(IdentityChainUnavailableError);
		chain.state.down = false;
		expect(await openMessage(message, reader(B), h.api, clientIdentity())).toMatchObject({content: 'later'});
	});

	/** a key set the server hands out for `sender` (its keyRef true to its keys), and a message it signs with it */
	async function planted(
		sender: `0x${string}`,
		ownershipSignature: `0x${string}`,
		extra: Partial<RegisteredKeySet> = {},
	) {
		const keySet = deriveKeySet(generatePrivateKey());
		const keyRef = await keySetRef(keySet);
		const registered: RegisteredKeySet = {
			user: sender,
			domain: DOMAIN,
			keyRef,
			keySet: publicOf(keySet),
			ownershipSignature,
			appOrigin: APP_ORIGIN,
			registered: 0,
			...extra,
		};
		const forger = {address: sender, keySet, keyRef, ownershipSignature} as unknown as TestUser;
		const message = {
			...(await h.compose({from: forger, to: B, content: 'planted', scheme: 'pairwise-v1'})),
			seq: 1,
			serverTimestamp: 0,
		} as Message;
		const source = {getKeySet: async () => ({keySet: registered})};
		return {message, source, registered};
	}

	it('refuses as unverified a key set planted for a wallet behind an ERC-6492 wrapper (no code: never "revoked")', async () => {
		const A = await createUser();
		const wrapped = concat([
			encodeAbiParameters(
				[{type: 'address'}, {type: 'bytes'}, {type: 'bytes'}],
				[zeroAddress, '0x', `0x${'11'.repeat(65)}`],
			),
			`0x${'6492'.repeat(16)}`,
		]).toLowerCase() as Hex;
		const {message, source} = await planted(A.address, wrapped);
		const opened = await openMessage(message, reader(B), source, clientIdentity());
		expect(opened.error?.code).toBe('unverified');
		expect(opened.content).toBeUndefined();
	});

	/** an ERC-6492 wrapper around junk, as a server could plant for any address */
	const wrappedJunk = () =>
		concat([
			encodeAbiParameters(
				[{type: 'address'}, {type: 'bytes'}, {type: 'bytes'}],
				[zeroAddress, '0x', `0x${'11'.repeat(65)}`],
			),
			`0x${'6492'.repeat(16)}`,
		]).toLowerCase() as Hex;

	it("never marks 'counterfactual' (a refused ERC-6492 claim for an address without code at the check) as revoked", async () => {
		// its code appears only after the block the check reads
		const S = await chain.createContractUser({deployedAt: chain.state.block + 10n});
		const {message, source} = await planted(S.address, wrappedJunk());
		const opened = await openMessage(message, reader(B), source, clientIdentity());
		expect(opened.error?.code).toBe('unverified');
	});

	it('never marks a refusal whose account the library could not tell (its code read failed) as revoked', async () => {
		const S = await chain.createContractUser();
		const {message, source} = await planted(S.address, wrappedJunk());
		chain.state.failGetCode = true;
		try {
			const opened = await openMessage(message, reader(B), source, clientIdentity());
			expect(opened.error?.code).toBe('unverified');
		} finally {
			chain.state.failGetCode = false;
		}
	});

	it('shows a key set the server planted for a contract account under the weaker marker only (the documented exception), and a forged message as unverified', async () => {
		const S = await chain.createContractUser();
		const {message, source, registered} = await planted(S.address, `0x${'22'.repeat(65)}`);
		const opened = await openMessage(message, reader(B), source, clientIdentity());
		expect(opened).toMatchObject({content: 'planted', senderKeyRevoked: {}});
		const forged = {...message, content: message.content.slice(0, -4) + 'AAAA'};
		expect((await openMessage(forged, reader(B), source, clientIdentity())).error).toBeDefined();
		expect(registered.verifiedAtBlock).toBeUndefined();
	});

	it('gives the weaker marker when the chain refuses the key set at the recorded block too', async () => {
		const S = await chain.createContractUser();
		const {message, source} = await planted(S.address, `0x${'33'.repeat(65)}`, {
			verifiedAtBlock: Number(chain.state.block),
		});
		const opened = await openMessage(message, reader(B), source, clientIdentity());
		expect(opened).toMatchObject({content: 'planted', senderKeyRevoked: {}});
	});

	it("opened once without the chain, a contract account's message is opened again with it", async () => {
		const S = await chain.createContractUser();
		const message = await sent(S, 'twice');
		expect((await openMessage(message, reader(B), h.api)).error?.code).toBe('unverified');
		expect(await openMessage(message, reader(B), h.api, clientIdentity())).toMatchObject({content: 'twice'});
	});

	it('never marks a wallet account', async () => {
		const A = await createUser();
		const message = await sent(A, 'from a wallet');
		chain.mine();
		const opened = await openMessage(message, reader(B), h.api, clientIdentity());
		expect(opened).toMatchObject({content: 'from a wallet'});
		expect(opened.senderKeyRevoked).toBeUndefined();
	});
});
