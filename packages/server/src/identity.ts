// The identity chain (ADR-0007): where the server checks an ownership proof
// whose account is a contract (a Safe, a 4337, 7702, frame-transaction or
// post-quantum account), by ERC-1271 on ONE chain per app origin that the
// deployment configures, never one a client names. Every ownership-proof check
// of the server goes through `checkOwnership`, which is delegated-identity's
// `verifyAccount` with the origin's chain: without one configured it is exactly
// the `ecrecover` check missiv always did, so a deployment that configures
// nothing behaves as before.
//
// The JSON-RPC reader, the cache and the IDENTITY_CHAINS format are
// delegated-identity's (shared with push-notification-server and the trigger
// service); this module only wires the env to them.
import {
	createVerificationCache,
	DEFAULT_RPC_TIMEOUT_MS,
	jsonRpcChainReader,
	parseIdentityChains,
	verifyAccount,
	type ChainReader,
	type VerificationCache,
	type VerificationPolicy,
	type VerifiedAccount,
} from 'delegated-identity';
import type {Address, PublicKeySet, String0x} from '@missiv/common';
import {MissivError} from './errors.js';
import type {Env} from './env.js';

/** The identity configuration of a deployment: the chain of each app origin, the policy, the gas, the cache. */
export type Identity = {
	/**
	 * the identity chain of a domain (the host of the app origins configured in
	 * IDENTITY_CHAINS), none when it has none (EOA only). By domain, not by the
	 * exact origin a proof names: every origin of a domain (`http://`, `https://`,
	 * the bare host) is checked on its chain, so a proof cannot avoid the chain
	 * by naming another origin of the domain
	 */
	chainOf(domain: string): ChainReader | undefined;
	policy: VerificationPolicy;
	gas?: bigint;
	cache: VerificationCache;
};

/** An ownership proof as missiv stores and receives it. */
export type OwnershipProof = {
	address: Address;
	/** the domain the key set is registered in (`appOrigin` is one of its origins): whose identity chain decides */
	domain: string;
	appOrigin: string;
	keySet: PublicKeySet;
	ownershipSignature: String0x;
};

/** how long one identity-chain JSON-RPC exchange may take before it fails (then `unavailable`): delegated-identity's default */
export const RPC_TIMEOUT_MS = DEFAULT_RPC_TIMEOUT_MS;

const ENV_KEYS = [
	'IDENTITY_CHAINS',
	'IDENTITY_POLICY',
	'IDENTITY_CALL_GAS',
	'IDENTITY_CODE_TTL_SECONDS',
	'IDENTITY_PROOF_TTL_SECONDS',
	'IDENTITY_REFUSAL_TTL_SECONDS',
] as const;

/** one per process (an isolate on Cloudflare), per configuration */
let resolved: {key: string; identity: Identity} | undefined;

/**
 * The identity configuration the env describes, made once per process and
 * configuration (its readers and its cache live as long as the process):
 *
 * - `IDENTITY_CHAINS`: `<domain>=<chainId>@<rpcUrl>` entries (delegated-identity's
 *   `parseIdentityChains`), at most one per domain. missiv also takes
 *   `<domain>=<chainId>` alone, its RPC then being `CHAIN_<chainId>` (the one
 *   contract-gated rooms read). The chain id is pinned: the reader checks it
 *   with `eth_chainId`, and a mismatch, or a domain whose `CHAIN_<chainId>` is
 *   unset, makes every check there `unavailable` (503), logged: a wallet's too,
 *   since every check with a chain first asks whether the account has code.
 * - `IDENTITY_POLICY`: `ecdsa-accepted` (default) or `ecdsa-rejected` (then no
 *   account proves itself in a domain without a chain).
 * - `IDENTITY_CALL_GAS`: the gas of each check's `eth_call` (default 30,000,000).
 * - `IDENTITY_CODE_TTL_SECONDS` (300), `IDENTITY_PROOF_TTL_SECONDS` (600: the
 *   off-chain revocation latency of contract accounts), `IDENTITY_REFUSAL_TTL_SECONDS` (5).
 *
 * Without IDENTITY_CHAINS none of the others is read (the convention missiv
 * shares with push-notification-server and the trigger service): `ecrecover`
 * alone, exactly as before.
 *
 * A malformed configuration throws (the request fails `internal`, logged): it
 * is never read as "no chain".
 */
export function identityFromEnv(env: Env): Identity {
	const chainVariables = Object.keys(env)
		.filter((name) => name.startsWith('CHAIN_'))
		.sort()
		.map((name) => [name, env[name as `CHAIN_${string}`]]);
	const key = JSON.stringify([ENV_KEYS.map((name) => env[name]), chainVariables]);
	if (resolved?.key === key) {
		return resolved.identity;
	}
	const identity = createIdentity(env);
	resolved = {key, identity};
	return identity;
}

function seconds(env: Env, name: (typeof ENV_KEYS)[number], fallback: number): number {
	const text = env[name];
	if (text === undefined || text === '') {
		return fallback * 1000;
	}
	const value = Number(text);
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`${name} is a number of seconds, got "${text}"`);
	}
	return value * 1000;
}

/** what a deployment with no IDENTITY_CHAINS gets: `ecrecover` alone, as before, whatever else is set */
const NO_IDENTITY_CHAIN: Identity = {
	chainOf: () => undefined,
	policy: 'ecdsa-accepted',
	cache: createVerificationCache(),
};

function createIdentity(env: Env): Identity {
	// the services' shared convention: no other IDENTITY_* is read without IDENTITY_CHAINS
	if (!(env.IDENTITY_CHAINS ?? '').trim()) {
		return NO_IDENTITY_CHAIN;
	}
	const policy = (env.IDENTITY_POLICY || 'ecdsa-accepted') as VerificationPolicy;
	if (policy !== 'ecdsa-accepted' && policy !== 'ecdsa-rejected') {
		throw new Error(`IDENTITY_POLICY is ecdsa-accepted or ecdsa-rejected, got "${policy}"`);
	}
	let gas: bigint | undefined;
	if (env.IDENTITY_CALL_GAS) {
		if (!/^[0-9]+$/.test(env.IDENTITY_CALL_GAS)) {
			throw new Error(`IDENTITY_CALL_GAS is a whole number, got "${env.IDENTITY_CALL_GAS}"`);
		}
		gas = BigInt(env.IDENTITY_CALL_GAS);
	}

	// `<domain>=<chainId>` takes its RPC from CHAIN_<chainId>; one without stays a
	// configured chain whose every read fails, so it answers `unavailable`
	const unreachable = new Map<string, number>();
	const entries: string[] = [];
	for (const raw of (env.IDENTITY_CHAINS ?? '').split(/[,\n]/)) {
		const entry = raw.trim();
		if (entry === '') {
			continue;
		}
		const equals = entry.indexOf('=');
		if (equals > 0 && !entry.includes('@', equals)) {
			const chainId = entry.slice(equals + 1).trim();
			const url = env[`CHAIN_${chainId}`];
			if (url) {
				entries.push(`${entry}@${url}`);
			} else {
				// parsed as if it had an RPC, so the domain and the id are checked the same way
				const parsed = parseIdentityChains(`${entry}@http://unconfigured.invalid`);
				for (const [origin, config] of parsed) {
					if (unreachable.has(origin)) {
						throw new Error(`${origin} has more than one identity chain`);
					}
					unreachable.set(origin, config.chainId);
				}
			}
			continue;
		}
		entries.push(entry);
	}
	// a URL holding a comma would be split here: parseIdentityChains then throws, never misreads it
	const configs = parseIdentityChains(entries.join(','));

	// keyed by the domain (the origin's host), which is what missiv registers under
	const chains = new Map<string, ChainReader>();
	const domainOf = (origin: string) => {
		const domain = new URL(origin).host;
		if (chains.has(domain)) {
			throw new Error(`${domain} has more than one identity chain`);
		}
		return domain;
	};
	for (const [origin, config] of configs) {
		if (unreachable.has(origin)) {
			throw new Error(`${origin} has more than one identity chain`);
		}
		chains.set(
			domainOf(origin),
			jsonRpcChainReader({
				url: config.url,
				chainId: config.chainId,
				// a hung RPC is `unavailable` (503) after this long per exchange (up to three in a
				// row for one check), not a request held for minutes
				timeoutMs: RPC_TIMEOUT_MS,
				onError: (error) => console.error(`identity chain of ${origin}: ${error.message}`),
			}),
		);
	}
	for (const [origin, chainId] of unreachable) {
		console.error(`identity chain of ${origin}: chain ${chainId} has no RPC (CHAIN_${chainId} is unset)`);
		const fail = async (): Promise<never> => {
			console.error(`identity chain of ${origin}: chain ${chainId} has no RPC (CHAIN_${chainId} is unset)`);
			throw new Error(`CHAIN_${chainId} is unset`);
		};
		chains.set(domainOf(origin), {chainId, getCode: fail, call: fail, blockNumber: fail});
	}

	const cache = createVerificationCache({
		codeTtlMs: seconds(env, 'IDENTITY_CODE_TTL_SECONDS', 300),
		positiveTtlMs: seconds(env, 'IDENTITY_PROOF_TTL_SECONDS', 600),
		negativeTtlMs: seconds(env, 'IDENTITY_REFUSAL_TTL_SECONDS', 5),
	});
	return {chainOf: (domain) => chains.get(domain), policy, gas, cache};
}

/**
 * delegated-identity's verdict on a proof, with the identity chain of its
 * domain (none: `ecrecover` alone; under `ecdsa-rejected` nothing, since no
 * account can prove itself without a chain).
 */
export async function verifyOwnership(identity: Identity, proof: OwnershipProof): Promise<VerifiedAccount> {
	const chain = identity.chainOf(proof.domain);
	if (!chain && identity.policy === 'ecdsa-rejected') {
		return {ok: false, reason: 'not-authorized'};
	}
	return verifyAccount(
		{
			address: proof.address,
			appOrigin: proof.appOrigin,
			keySet: proof.keySet,
			ownershipSignature: proof.ownershipSignature,
		},
		chain ? {chain, policy: identity.policy, gas: identity.gas, cache: identity.cache} : undefined,
	);
}

/**
 * Check an ownership proof, or refuse it: `malformed` is `invalid_request`,
 * `not-authorized` is `forbidden`, `unavailable` (the chain's RPC failed) is
 * `unavailable` (503), never a refusal. Answers the block the account's code
 * accepted it at, for a contract account checked on a chain.
 */
export async function checkOwnership(
	identity: Identity,
	proof: OwnershipProof,
	refusal: string,
): Promise<{block?: number}> {
	const verdict = await verifyOwnership(identity, proof);
	if (verdict.ok) {
		return verdict.via === 'contract' && verdict.block !== undefined ? {block: Number(verdict.block)} : {};
	}
	switch (verdict.reason) {
		case 'malformed':
			throw new MissivError('invalid_request', 'malformed ownership signature');
		case 'unavailable':
			throw new MissivError(
				'unavailable',
				'the ownership proof cannot be checked now (the identity chain is unavailable); retry later',
			);
		default:
			throw new MissivError('forbidden', refusal);
	}
}
