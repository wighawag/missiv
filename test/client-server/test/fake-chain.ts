// A scripted identity chain on a loopback port, answering the JSON-RPC that
// delegated-identity's `jsonRpcChainReader` sends (`eth_chainId`,
// `eth_blockNumber`, `eth_getCode`, `eth_call`), so the server and the client
// are tested over real HTTP with the real reader and `verifyAccount`, and only
// the chain is a double. Its contract accounts behave as a 1-of-1 Safe: one
// owner at a time (rotated at a block), accepting a signature that holds the
// owner's raw signature over the hash in any of its 65-byte chunks (so a long,
// multi-owner-shaped signature works too). The check's call is decoded by
// finding the account in its constructor arguments (delegated-identity's
// AccountSignatureCheck: account, hash, the signature's offset, the factory,
// the factory call's offset, then the signature), which is all the double needs
// of that helper; the helper itself is tested against a real EVM, with real
// Safes, in delegated-identity.
import {createServer, type Server} from 'node:http';
import {AddressInfo} from 'node:net';
import {hashMessage, recoverAddress, serializeSignature, type Hex} from 'viem';
import {generatePrivateKey, privateKeyToAccount, sign} from 'viem/accounts';
import {deriveKeySet, keySetRef, originPublicKeyPublicationMessage, type PublicKeySet} from 'delegated-identity';
import {APP_ORIGIN, type TestUser} from './setup.js';

type Owner = {address: Hex; privateKey: Hex};

type ContractAccount = {
	/** the owner from each block on, in order */
	owners: {fromBlock: bigint; owner: Owner}[];
};

export type FakeChain = Awaited<ReturnType<typeof startFakeChain>>;

export async function startFakeChain(options?: {chainId?: number}) {
	const state = {
		chainId: BigInt(options?.chainId ?? 31337),
		/** what eth_chainId answers (another id: a misconfigured RPC) */
		answersChainId: BigInt(options?.chainId ?? 31337),
		block: 100n,
		/** false: a pruned node, which cannot read state older than the latest block */
		archive: true,
		/** true: every request fails (HTTP 503) */
		down: false,
		/** true: eth_getCode fails (a JSON-RPC error), everything else answers */
		failGetCode: false,
		calls: [] as string[],
	};
	const accounts = new Map<string, ContractAccount>();

	function ownerAt(account: ContractAccount, block: bigint): Owner | undefined {
		let owner: Owner | undefined;
		for (const entry of account.owners) {
			if (entry.fromBlock <= block) owner = entry.owner;
		}
		return owner;
	}

	async function accepts(data: string, block: bigint): Promise<boolean> {
		const hex = data.slice(2).toLowerCase();
		for (const [address, account] of accounts) {
			const word = address.slice(2).padStart(64, '0');
			const at = hex.indexOf(word);
			if (at < 0 || at % 2 !== 0) continue;
			const hash = `0x${hex.slice(at + 64, at + 128)}` as Hex;
			const signatureOffset = Number(BigInt(`0x${hex.slice(at + 128, at + 192)}`));
			const start = at + signatureOffset * 2;
			const length = Number(BigInt(`0x${hex.slice(start, start + 64)}`));
			const signature = hex.slice(start + 64, start + 64 + length * 2);
			// no code at that block (not deployed yet): nothing to accept it
			if (account.owners[0].fromBlock > block) return false;
			const owner = ownerAt(account, block);
			if (!owner) return false;
			for (let i = 0; i + 130 <= signature.length; i += 130) {
				try {
					const signer = await recoverAddress({hash, signature: `0x${signature.slice(i, i + 130)}`});
					if (signer.toLowerCase() === owner.address.toLowerCase()) return true;
				} catch {
					// not a signature: the next chunk
				}
			}
			return false;
		}
		return false;
	}

	function blockOf(tag: unknown): bigint {
		if (tag === undefined || tag === 'latest') return state.block;
		const block = BigInt(tag as string);
		if (!state.archive && block < state.block) {
			throw {code: -32000, message: 'missing trie node (not an archive node)'};
		}
		return block;
	}

	async function answer(method: string, params: any[]): Promise<unknown> {
		switch (method) {
			case 'eth_chainId':
				return `0x${state.answersChainId.toString(16)}`;
			case 'eth_blockNumber':
				return `0x${state.block.toString(16)}`;
			case 'eth_getCode': {
				if (state.failGetCode) throw {code: -32000, message: 'eth_getCode failed'};
				const block = blockOf(params[1]);
				const account = accounts.get(String(params[0]).toLowerCase());
				return account && account.owners[0].fromBlock <= block ? '0x6080604052' : '0x';
			}
			case 'eth_call': {
				const block = blockOf(params[1]);
				return (await accepts(params[0].data, block)) ? '0x01' : '0x00';
			}
			default:
				throw {code: -32601, message: `no ${method}`};
		}
	}

	const server: Server = createServer((request, response) => {
		let body = '';
		request.on('data', (chunk) => (body += chunk));
		request.on('end', async () => {
			if (state.down) {
				response.writeHead(503).end('down');
				return;
			}
			const {id, method, params} = JSON.parse(body);
			state.calls.push(method);
			try {
				const result = await answer(method, params);
				response.writeHead(200, {'content-type': 'application/json'});
				response.end(JSON.stringify({jsonrpc: '2.0', id, result}));
			} catch (error) {
				response.writeHead(200, {'content-type': 'application/json'});
				response.end(JSON.stringify({jsonrpc: '2.0', id, error}));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	function newOwner(): Owner {
		const privateKey = generatePrivateKey();
		return {address: privateKeyToAccount(privateKey).address, privateKey};
	}

	/** an owner's raw signature over the EIP-191 digest of the publication message, as a Safe owner signs for it */
	async function ownerSignature(owner: Owner, keySet: PublicKeySet, origin = APP_ORIGIN): Promise<Hex> {
		const hash = hashMessage(originPublicKeyPublicationMessage(origin, keySet));
		return serializeSignature(await sign({hash, privateKey: owner.privateKey})).toLowerCase() as Hex;
	}

	/**
	 * A test user whose account is a contract of this chain (deployed now), its
	 * ownership proof signed by the account's owner; `rotate` replaces the owner
	 * from the next block on. `walletKey`: the address is that key's, as a 7702
	 * account's (a wallet that moved to code), whose old key can still sign.
	 */
	async function createContractUser(options?: {
		walletKey?: Hex;
		/** the block its code appears at (default: now) */
		deployedAt?: bigint;
	}): Promise<TestUser & {owner: Owner; rotate(): Owner; sign(keySet: PublicKeySet, owner?: Owner): Promise<Hex>}> {
		const address = privateKeyToAccount(options?.walletKey ?? generatePrivateKey()).address.toLowerCase() as Hex;
		const owner = newOwner();
		const account: ContractAccount = {owners: [{fromBlock: options?.deployedAt ?? state.block, owner}]};
		accounts.set(address, account);
		const originPrivateKey = generatePrivateKey();
		const keySet = deriveKeySet(originPrivateKey);
		return {
			address,
			originPrivateKey,
			keySet,
			keyRef: await keySetRef(keySet),
			ownershipSignature: await ownerSignature(owner, keySet),
			signPublication: (keySet, origin) => ownerSignature(owner, keySet, origin),
			owner,
			rotate() {
				const next = newOwner();
				state.block += 1n;
				account.owners.push({fromBlock: state.block, owner: next});
				return next;
			},
			sign: (keySet, by = owner) => ownerSignature(by, keySet),
		};
	}

	return {
		url,
		state,
		/** the next block */
		mine() {
			state.block += 1n;
		},
		createContractUser,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
