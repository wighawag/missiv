import {describe, it, expect} from 'vitest';
import {identityFromEnv} from './identity.js';

describe('identityFromEnv', () => {
	it('has no chain for any origin when IDENTITY_CHAINS is unset (wallet accounts only, as before)', () => {
		const identity = identityFromEnv({});
		expect(identity.chainOf('https://game.example')).toBeUndefined();
		expect(identity.policy).toBe('ecdsa-accepted');
	});

	it('gives each listed domain its chain, keyed by the app origin a proof names', () => {
		const identity = identityFromEnv({
			IDENTITY_CHAINS: 'game.example=10@https://rpc.example/key, localhost:5173=31337@http://127.0.0.1:8545',
		});
		expect(identity.chainOf('https://game.example')?.chainId).toBe(10);
		expect(identity.chainOf('http://localhost:5173')?.chainId).toBe(31337);
		expect(identity.chainOf('https://other.example')).toBeUndefined();
	});

	it('takes the RPC of `<domain>=<chainId>` from CHAIN_<chainId>, and keeps a chain that always fails without it', async () => {
		const named = identityFromEnv({IDENTITY_CHAINS: 'game.example=10', CHAIN_10: 'https://rpc.example'});
		expect(named.chainOf('https://game.example')?.chainId).toBe(10);
		const unset = identityFromEnv({IDENTITY_CHAINS: 'game.example=10'});
		const chain = unset.chainOf('https://game.example');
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
		expect(() => identityFromEnv({IDENTITY_POLICY: 'any'})).toThrow();
		expect(() => identityFromEnv({IDENTITY_CALL_GAS: '1e9'})).toThrow();
		expect(() => identityFromEnv({IDENTITY_PROOF_TTL_SECONDS: '-1'})).toThrow();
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
