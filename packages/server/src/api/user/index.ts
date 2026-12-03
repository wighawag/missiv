import {Hono} from 'hono';
import {
	ActionEditDomainUserSchema,
	ActionGetDomainUserSchema,
	ActionGetKeySetSchema,
	ActionRegisterDomainUserSchema,
	RouteOptions,
} from '../../types.js';
import {keySetRef} from 'delegated-identity';
import {checkOwnership, identityFromEnv} from '../../identity.js';
import {isOriginOfDomain} from '@missiv/common';
import {refuseReplay, requireAccount, requireSigner, setup} from '../../setup.js';
import {Env} from '../../env.js';
import {MissivError, validateJSON} from '../../errors.js';
import {limitPerIP} from '../../rate-limit.js';

export function getUserAPI<CustomEnv extends Env>(options: RouteOptions<CustomEnv>) {
	const app = new Hono<{Bindings: CustomEnv}>()
		// a registration charges the IP's budget (the one /session charges) before its signature is checked
		.use('/register', limitPerIP(options))
		.use(setup({serverOptions: options}))
		/**
		 * Register a key set: the request signed by its Ed25519 signing key, its
		 * ownership proof the claimed account's for it and the app origin
		 * (delegated-identity's `verifyAccount`, on the app origin's identity chain
		 * when one is configured, ADR-0007: a contract account's code decides; with
		 * none, `ecrecover`), the app origin one of the domain, and no replay of an
		 * accepted registration within its window (a replayed older one would make a
		 * replaced key set current again). A chain that cannot be read answers 503
		 * `unavailable`, never a refusal.
		 */
		.post('/register', validateJSON(ActionRegisterDomainUserSchema), async (c) => {
			const action = c.req.valid('json');
			const signingKey = requireSigner(c);
			if (!isOriginOfDomain(action.appOrigin, action.domain)) {
				throw new MissivError('invalid_request', `${action.appOrigin} is not an origin of ${action.domain}`);
			}
			if (action.keySet.signing.publicKey !== signingKey) {
				throw new MissivError('forbidden', `the request is not signed by the signing key of the key set`);
			}

			const {block} = await checkOwnership(
				identityFromEnv(c.get('config').env),
				{
					address: action.address,
					domain: action.domain,
					appOrigin: action.appOrigin,
					keySet: action.keySet,
					ownershipSignature: action.ownershipSignature,
				},
				`the ownership signature is not ${action.address}'s for this key set and ${action.appOrigin}`,
			);

			await refuseReplay(c);
			const keyRef = await keySetRef(action.keySet);
			await c.get('config').stores.keys.register(action.address, keyRef, Date.now(), action, block);
			return c.json({ok: true, message: 'Registered'} as const, 201);
		})
		.post('/editUser', validateJSON(ActionEditDomainUserSchema), async (c) => {
			const action = c.req.valid('json');
			const {account} = requireAccount(c, action.domain);
			await c.get('config').stores.keys.editUser(account, Date.now(), action);
			return c.json({ok: true, message: 'Edited'} as const);
		})
		.post('/getDomainUser', validateJSON(ActionGetDomainUserSchema), async (c) => {
			const action = c.req.valid('json');
			return c.json(await c.get('config').stores.keys.getDomainUser(action.domain, action.address));
		})
		.post('/getKeySet', validateJSON(ActionGetKeySetSchema), async (c) => {
			const action = c.req.valid('json');
			return c.json(await c.get('config').stores.keys.getKeySet(action.domain, action.keyRef));
		});

	return app;
}
