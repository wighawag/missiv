import {describe, it, expect} from 'vitest';
import {identityFromEnv} from './identity.js';

describe('identityFromEnv', () => {
	it('has no chain for any origin when IDENTITY_CHAINS is unset (wallet accounts only, as before)', () => {
		const identity = identityFromEnv({});
		expect(identity.chainOf('game.example')).toBeUndefined();
		expect(identity.policy).toBe('ecdsa-accepted');
	});

	it('gives each listed domain its chain, keyed by the domain (every origin of it)', () => {
		const identity = identityFromEnv({
			IDENTITY_CHAINS: 'game.example=10@https://rpc.example/key, localhost:5173=31337@http://127.0.0.1:8545',
		});
		expect(identity.chainOf('game.example')?.chainId).toBe(10);
		expect(identity.chainOf('localhost:5173')?.chainId).toBe(31337);
		expect(identity.chainOf('other.example')).toBeUndefined();
	});

	it('takes the RPC of `<domain>=<chainId>` from CHAIN_<chainId>, and keeps a chain that always fails without it', async () => {
		const named = identityFromEnv({IDENTITY_CHAINS: 'game.example=10', CHAIN_10: 'https://rpc.example'});
		expect(named.chainOf('game.example')?.chainId).toBe(10);
		const unset = identityFromEnv({IDENTITY_CHAINS: 'game.example=10'});
		const chain = unset.chainOf('game.example');
		expect(chain?.chainId).toBe(10);
		await expect(chain!.getCode('0x0000000000000000000000000000000000000001')).rejects.toThrow('CHAIN_10');
	});

	it('refuses a malformed configuration rather than reading it as "no chain"', () => {
		expect(() =>
			identityFromEnv({IDENTITY_CHAINS: 'game.example=10@https://a.example,game.example=11@https://b.example'}),
		).toThrow();
		expect(() => identityFromEnv({IDENTITY_CHAINS: 'game.example=10,game.example=11'})).toThrow();
		expect(() =>
			identityFromEnv({IDENTITY_CHAINS: 'game.example=10@https://a.example,game.example=11', CHAIN_11: 'https://b'}),
		).toThrow();
		expect(() => identityFromEnv({IDENTITY_CHAINS: 'game.example=x@https://a.example'})).toThrow();
		const chains = {IDENTITY_CHAINS: 'game.example=10@https://rpc.example'};
		expect(() => identityFromEnv({...chains, IDENTITY_POLICY: 'any'})).toThrow();
		// a domain written as two origins is two chains for one domain
		expect(() =>
			identityFromEnv({
				IDENTITY_CHAINS: 'https://game.example=10@https://a.example,http://game.example=10@https://a.example',
			}),
		).toThrow();
		expect(() => identityFromEnv({...chains, IDENTITY_CALL_GAS: '1e9'})).toThrow();
		// an RPC URL with credentials (delegated-identity 0.3.3), written out or through CHAIN_<chainId>
		expect(() => identityFromEnv({IDENTITY_CHAINS: 'game.example=10@https://user:secret@rpc.example'})).toThrow();
		expect(() =>
			identityFromEnv({IDENTITY_CHAINS: 'game.example=10', CHAIN_10: 'https://user:secret@rpc.example'}),
		).toThrow();
		expect(() => identityFromEnv({...chains, IDENTITY_PROOF_TTL_SECONDS: '-1'})).toThrow();
	});

	it('reads no other IDENTITY_* without IDENTITY_CHAINS (exactly as before)', () => {
		const identity = identityFromEnv({IDENTITY_POLICY: 'ecdsa-rejected', IDENTITY_CALL_GAS: 'x'});
		expect(identity.policy).toBe('ecdsa-accepted');
		expect(identity.chainOf('game.example')).toBeUndefined();
	});

	it('reads the policy and the gas', () => {
		const identity = identityFromEnv({
			IDENTITY_CHAINS: 'game.example=10@https://rpc.example',
			IDENTITY_POLICY: 'ecdsa-rejected',
			IDENTITY_CALL_GAS: '50000000',
		});
		expect(identity.policy).toBe('ecdsa-rejected');
		expect(identity.gas).toBe(50_000_000n);
	});

	it('is made once per configuration (its readers and cache live with the process)', () => {
		const env = {IDENTITY_CHAINS: 'game.example=10@https://rpc.example'};
		expect(identityFromEnv({...env})).toBe(identityFromEnv({...env}));
	});
});
