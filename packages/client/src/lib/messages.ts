// What the client trusts, and how: missiv's server is an untrusted relay, so
// every key set the client uses is checked against the wallet's ownership proof
// (delegated-identity) before use, every message it sends is signed by the
// sender's Ed25519 signing key, and every message it reads is checked and
// decrypted on its own, into a content or an error, never a verdict thrown
// that would stop the rest of the thread.
//
// The missiv message (ADR-0004, ADR-0006 "The message"; `@missiv/common`'s
// `Message`): one ciphertext per message, signed once, `pairwise-v1` or
// `clear`. `composeMessage` / `composeIntroduction` build one to send,
// `openMessage` reads one, fetching the sender's key set by `senderKeyRef`.
import {
	createVerificationCache,
	keySetRef,
	verifyAccount,
	type ChainReader,
	type VerificationCache,
	type VerificationPolicy,
	type VerifiedAccount
} from 'delegated-identity';
import {
	conversationIDOf,
	decryptPairwise,
	encryptPairwise,
	isOriginOfDomain,
	keyRefsOfPairwiseKeyID,
	membersOfConversationID,
	MESSAGE_SCHEMES,
	MessageSchema,
	newULID,
	pairwiseKeyID,
	RoomMessageSchema,
	domainOfRoom,
	verifyRoomMessage,
	sameMember,
	signMessage,
	toMember,
	verifyMessage,
	type ActionGetKeySet,
	type Address,
	type DomainUser,
	type KeySet,
	type Message,
	type MessageToSend,
	type PublicKey,
	type PublicKeySet,
	type RegisteredKeySet,
	type ResponseGetKeySet,
	type RoomMessage,
	type String0x
} from '@missiv/common';
import { checkSenderHandle, type HandleResolver, type HandleStatus } from './handles.js';

/**
 * The keys of the account using the client: its key set in the app, private
 * halves included (`@etherplay/connect`'s `account.keySet`, derived by
 * delegated-identity's `deriveKeySet`).
 */
export type AccountKeys = { keySet: KeySet };

/** The public half of a key set: what is registered and sent, never a private key. */
export function publicKeySetOf(keySet: PublicKeySet): PublicKeySet {
	return {
		signing: { publicKey: keySet.signing.publicKey.toLowerCase() as PublicKey },
		encryption: { publicKey: keySet.encryption.publicKey.toLowerCase() as PublicKey }
	};
}

/** Whether two key sets have the same two public keys. */
export function sameKeySet(a: PublicKeySet, b: PublicKeySet): boolean {
	return (
		a.signing.publicKey.toLowerCase() === b.signing.publicKey.toLowerCase() &&
		a.encryption.publicKey.toLowerCase() === b.encryption.publicKey.toLowerCase()
	);
}

// the identity chain's reader and cache, delegated-identity's, for the app to build `IdentityOptions` with
export {
	createVerificationCache,
	jsonRpcChainReader,
	type ChainReader,
	type VerificationCache
} from 'delegated-identity';

/**
 * The app's identity chain (ADR-0007), where the client checks the ownership
 * proof of an account whose authority is code (a Safe, a 4337, 7702,
 * frame-transaction or post-quantum account) by ERC-1271: the APP's choice (one
 * chain per app domain), never one the server names. Without `chain` only
 * `ecrecover` proves an account, as before: a contract account's key set is
 * never verified.
 */
export type IdentityOptions = {
	/** a reader of the identity chain: delegated-identity's `jsonRpcChainReader({url, chainId})`, or one over the app's own client */
	chain?: ChainReader;
	/** `ecdsa-accepted` (default) or `ecdsa-rejected` */
	policy?: VerificationPolicy;
	/** the gas limit of each check's `eth_call` (default 30,000,000) */
	gas?: bigint;
	/**
	 * where verdicts are reused (`createVerificationCache`); by default one per
	 * page. Its time to live of an accepted contract proof (10 min) is how long a
	 * key the account removed still reads as verified here
	 */
	cache?: VerificationCache;
};

let defaultCache: VerificationCache | undefined;

function verificationOptions(identity: IdentityOptions | undefined) {
	if (!identity?.chain) {
		if (identity?.policy === 'ecdsa-rejected') {
			// a configuration error, said once and loudly rather than every proof read as unverified
			throw new Error(
				"the 'ecdsa-rejected' policy needs the identity chain: without one no account could prove itself"
			);
		}
		return undefined;
	}
	return {
		chain: identity.chain,
		policy: identity.policy,
		gas: identity.gas,
		cache: identity.cache ?? (defaultCache ??= createVerificationCache())
	};
}

/** An ownership proof as the server returns it with a key set. */
export type OwnershipProof = {
	address: Address;
	domain: string;
	keySet: PublicKeySet;
	appOrigin: string;
	ownershipSignature: `0x${string}`;
};

/** what `ecrecover` proved: true for ever, so kept for the page's life */
const ecdsaProofs = new Map<string, Promise<VerifiedAccount>>();

/**
 * delegated-identity's verdict on an ownership proof, `appOrigin` an origin of
 * `domain` (else `not-authorized`), on the app's identity chain when it gives
 * one. `unavailable` (the chain could not be read) is a verdict on nothing.
 */
export async function checkOwnership(
	proof: OwnershipProof,
	identity?: IdentityOptions,
	atBlock?: bigint
): Promise<VerifiedAccount> {
	if (!isOriginOfDomain(proof.appOrigin, proof.domain)) {
		return { ok: false, reason: 'not-authorized' };
	}
	const options = verificationOptions(identity);
	const check = () =>
		verifyAccount(
			{
				address: proof.address,
				appOrigin: proof.appOrigin,
				keySet: proof.keySet,
				ownershipSignature: proof.ownershipSignature
			},
			atBlock === undefined ? options : { ...options, atBlock }
		).catch((): VerifiedAccount => ({ ok: false, reason: 'malformed' }));
	if (options?.chain) {
		// delegated-identity's cache holds what the chain said, for its lifetimes
		return check();
	}
	const cacheID = [
		proof.address,
		proof.keySet?.signing?.publicKey,
		proof.keySet?.encryption?.publicKey,
		proof.appOrigin,
		proof.ownershipSignature
	]
		.join(':')
		.toLowerCase();
	let verified = ecdsaProofs.get(cacheID);
	if (!verified) {
		verified = check();
		ecdsaProofs.set(cacheID, verified);
	}
	return verified;
}

/** Thrown when a verdict needs the identity chain and the chain cannot be read: not a verdict, retried later. */
export class IdentityChainUnavailableError extends Error {
	constructor() {
		super('the identity chain is unavailable: the ownership proof cannot be checked now');
		this.name = 'IdentityChainUnavailableError';
	}
}

/**
 * Whether `keySet` is a key set `address` authorized for an app of `domain`:
 * the ownership proof is `address`'s for `appOrigin` (delegated-identity's
 * `verifyAccount`, on the app's identity chain when `identity` gives one), and
 * `appOrigin` is an origin of `domain`. The server's word is never enough.
 * Throws `IdentityChainUnavailableError` when the chain cannot be read.
 */
export async function verifyOwnership(
	proof: OwnershipProof,
	identity?: IdentityOptions
): Promise<boolean> {
	const verdict = await checkOwnership(proof, identity);
	if (!verdict.ok && verdict.reason === 'unavailable') {
		throw new IdentityChainUnavailableError();
	}
	return verdict.ok;
}

/**
 * Whether a registered key set the server returned (`getDomainUser`'s current
 * one, or `getKeySet`'s) is what it claims: its keys proven by its wallet for
 * its domain, and its reference the `keySetRef` of its keys.
 */
export async function verifyKeySet(
	registered: Pick<
		RegisteredKeySet,
		'user' | 'domain' | 'keyRef' | 'keySet' | 'ownershipSignature' | 'appOrigin'
	>,
	expected: { address: Address; domain: string; keyRef?: string },
	identity?: IdentityOptions
): Promise<boolean> {
	return (await checkKeySet(registered, expected, identity)) === true;
}

/**
 * `verifyKeySet`'s verdict: true, false, or delegated-identity's refusal of
 * the ownership proof alone (the key set otherwise what it claims), for
 * `openMessage` to tell a contract account that no longer accepts the proof.
 */
async function checkKeySet(
	registered: Pick<
		RegisteredKeySet,
		'user' | 'domain' | 'keyRef' | 'keySet' | 'ownershipSignature' | 'appOrigin'
	>,
	expected: { address: Address; domain: string; keyRef?: string },
	identity: IdentityOptions | undefined
): Promise<true | false | (VerifiedAccount & { ok: false })> {
	if (
		registered.user.toLowerCase() !== expected.address.toLowerCase() ||
		registered.domain !== expected.domain ||
		(expected.keyRef !== undefined && registered.keyRef !== expected.keyRef.toLowerCase())
	) {
		return false;
	}
	try {
		if ((await keySetRef(registered.keySet)) !== registered.keyRef) {
			return false;
		}
	} catch {
		return false;
	}
	const verdict = await checkOwnership(
		{
			address: registered.user,
			domain: registered.domain,
			keySet: registered.keySet,
			appOrigin: registered.appOrigin,
			ownershipSignature: registered.ownershipSignature
		},
		identity
	);
	if (verdict.ok) {
		return true;
	}
	if (verdict.reason === 'unavailable') {
		throw new IdentityChainUnavailableError();
	}
	return verdict;
}

/**
 * Whether a domain user the server returned is what it claims: its current key
 * set proven by its wallet (on the app's identity chain, `identity`, for a
 * contract account), for its domain. Throws `IdentityChainUnavailableError`
 * when the chain cannot be read.
 */
export function verifyDomainUser(
	domainUser: DomainUser,
	expected: { address: Address; domain: string },
	identity?: IdentityOptions
): Promise<boolean> {
	return verifyKeySet(domainUser, expected, identity);
}

export type MessageErrorCode =
	/** the sender's key set is not proven by the sender's wallet, or this message is not signed by it */
	| 'unverified'
	/** it is signed, but its content cannot be decrypted with this account's key set */
	| 'undecryptable';

// ------------------------------------------------------------------------------------------------
// the missiv message: one ciphertext per message (ADR-0004, ADR-0006)
// ------------------------------------------------------------------------------------------------

const keyRefCache = new Map<string, Promise<String0x>>();

/** The keyRef (delegated-identity's `keySetRef`) of a key set, cached. */
export function keyRefOf(keySet: PublicKeySet): Promise<String0x> {
	const cacheID = `${keySet.signing.publicKey}:${keySet.encryption.publicKey}`.toLowerCase();
	let keyRef = keyRefCache.get(cacheID);
	if (!keyRef) {
		keyRef = keySetRef(publicKeySetOf(keySet));
		keyRefCache.set(cacheID, keyRef);
		keyRef.catch(() => keyRefCache.delete(cacheID));
	}
	return keyRef;
}

/** Where a 1:1 message goes: the domain and namespace of the conversation of its two members. */
export type MessageDestination = { domain: string; namespace: string };

/**
 * A `pairwise-v1` message from `sender` to `recipient`, encrypted and signed:
 * one ciphertext both members read. Each is a member (ADR-0008): an account
 * and, optionally, the app's `handle` inside it ('' for none); two handles of
 * one account are two members (its key set agreed with itself), the same
 * member twice is refused. `recipient.keySet` must be a verified key set
 * (`verifyDomainUser`); `keyID` names it and the sender's. `messageID` is a
 * fresh ULID unless given (a retry of the same message reuses its messageID
 * and signature).
 */
export async function composeMessage(params: {
	destination: MessageDestination;
	sender: { address: Address; handle?: string } & AccountKeys;
	recipient: { address: Address; handle?: string; keySet: PublicKeySet };
	text: string;
	messageID?: string;
}): Promise<MessageToSend> {
	const { keySet } = params.sender;
	const senderKeyRef = await keyRefOf(keySet);
	const recipientKeyRef = await keyRefOf(params.recipient.keySet);
	const header = {
		...messageHeaderFields(params),
		senderKeyRef,
		scheme: 'pairwise-v1' as const,
		keyID: pairwiseKeyID(senderKeyRef, recipientKeyRef)
	};
	const content = await encryptPairwise(
		header,
		params.text,
		keySet.encryption.privateKey,
		params.recipient.keySet.encryption.publicKey
	);
	const message = { ...header, content };
	return { ...message, signature: await signMessage(message, keySet.signing.privateKey) };
}

/**
 * A `clear` message (an introduction) from `sender` to `recipient`, signed: the
 * server and anyone it shows it to can read it. Only when the user asks, to
 * reach a recipient with no verified key set; never a fallback.
 */
export async function composeIntroduction(params: {
	destination: MessageDestination;
	sender: { address: Address; handle?: string } & AccountKeys;
	recipient: { address: Address; handle?: string };
	text: string;
	messageID?: string;
}): Promise<MessageToSend> {
	const message = {
		...messageHeaderFields(params),
		senderKeyRef: await keyRefOf(params.sender.keySet),
		scheme: 'clear' as const,
		keyID: null,
		content: params.text
	};
	return {
		...message,
		signature: await signMessage(message, params.sender.keySet.signing.privateKey)
	};
}

function messageHeaderFields(params: {
	destination: MessageDestination;
	sender: { address: Address; handle?: string };
	recipient: { address: Address; handle?: string };
	messageID?: string;
}) {
	const sender = toMember({ account: params.sender.address, handle: params.sender.handle });
	const recipient = toMember({
		account: params.recipient.address,
		handle: params.recipient.handle
	});
	if (sameMember(sender, recipient)) {
		throw new Error(
			'a 1:1 message goes to another member (another account, or another handle of this one)'
		);
	}
	return {
		domain: params.destination.domain,
		namespace: params.destination.namespace,
		conversationID: conversationIDOf([sender, recipient]),
		messageID: params.messageID ?? newULID(),
		sender: sender.account,
		senderHandle: sender.handle
	};
}

/** Where `openMessage` reads key sets by keyRef: `API`'s `getKeySet`, or anything answering as it does. */
export type KeySetSource = {
	getKeySet(action: ActionGetKeySet): Promise<ResponseGetKeySet>;
};

const keySetCaches = new WeakMap<
	KeySetSource,
	Map<string, Promise<RegisteredKeySet | undefined>>
>();

/**
 * A registered key set by (domain, keyRef), as `source` answers it. A key set
 * never changes once registered, so the answer is cached per source (checked
 * on every use all the same); a fetch that throws is not.
 */
function fetchKeySet(
	source: KeySetSource,
	domain: string,
	keyRef: String0x
): Promise<RegisteredKeySet | undefined> {
	let cache = keySetCaches.get(source);
	if (!cache) {
		cache = new Map();
		keySetCaches.set(source, cache);
	}
	const cacheID = `${domain}:${keyRef}`;
	let keySet = cache.get(cacheID);
	if (!keySet) {
		keySet = source.getKeySet({ type: 'getKeySet', domain, keyRef }).then((r) => r.keySet);
		cache.set(cacheID, keySet);
		keySet.catch(() => cache.delete(cacheID));
	}
	return keySet;
}

/** A message as the client shows it: its text, or why it cannot be shown. */
export type OpenedMessage = Omit<Message, 'content'> &
	(
		| {
				content: string;
				error?: undefined;
				/**
				 * set when the sender is a contract account (checked on the app's identity
				 * chain) that no longer accepts the key set that signed this message: a key
				 * the account authorized and has since removed or rotated (ADR-0007). With
				 * `authorizedAtBlock`, the chain itself proved the account accepted that key
				 * set at that block ("authorized at block B, revoked since"); without it,
				 * only the server's check at registration vouches for it (weaker: show it
				 * as "sent by a key this account no longer authorizes"). Either way it
				 * proves the KEY was the account's, not that the message was written before
				 * the revocation (its time is the signer's). Never show it as verified.
				 */
				senderKeyRevoked?: { authorizedAtBlock?: number };
				/**
				 * for a message whose `senderHandle` is set (ADR-0008): whether its sender's
				 * account held that handle when the server stored it, by the app's handle
				 * resolver (`HandleStatus`; `unchecked` without one). missiv never proves a
				 * handle: show a `not-held` one as a false claim (another account's handle,
				 * or one claimed after it passed to another account). `pending`: stored
				 * after the resolver's `knownUntil`, not judged yet: keep it, and open it
				 * again once the resolver advanced (never cached, so that is the re-check)
				 */
				senderHandleStatus?: HandleStatus;
		  }
		| { content?: undefined; error: { code: MessageErrorCode; message: string } }
	);

const openedCache = new Map<string, OpenedMessage>();

/**
 * Check one message and decrypt it for the reader: the sender's key set,
 * fetched by `senderKeyRef` through `getKeySet` (current or replaced), against
 * its keyRef and the sender's ownership proof; the signature against its
 * signing key; then, for `pairwise-v1`, the ciphertext with the key of the two
 * key sets `keyID` names, one of which must be the reader's. The sender reading
 * its own message fetches the other key set of `keyID` the same way (its
 * keyRef, which the signature covers, is all it needs checking against).
 *
 * Each message on its own, so one bad message never hides the others: a
 * message that fails a check is `unverified`, one that is signed but cannot be
 * read with the reader's key set (another keyID, a replaced key set, a
 * tampered ciphertext, an unknown scheme) is `undecryptable`. Neither is
 * thrown. A `getKeySet` that throws (the server unreachable) is not a verdict
 * on the message: it is thrown, and nothing is cached, so a later call retries;
 * so is an identity chain that cannot be read (`IdentityChainUnavailableError`).
 *
 * With `identity` (the app's identity chain, ADR-0007), a contract account's
 * key set is checked by its code, now: a message signed by a key set its
 * account has since stopped accepting is shown with `senderKeyRevoked` (proven
 * on chain at `verifiedAtBlock` when the chain can say), never as unverified
 * and never as verified.
 *
 * A message with a sender handle (ADR-0008) is checked against the app's
 * `handles` resolver: shown with `senderHandleStatus` (a resolver that throws
 * is no verdict: thrown, as an unreachable server is).
 */
export async function openMessage(
	message: Message,
	reader: { address: Address; domain: string } & AccountKeys,
	keySets: KeySetSource,
	identity?: IdentityOptions,
	handles?: HandleResolver
): Promise<OpenedMessage> {
	const opened = await openSignedMessage(message, reader, keySets, identity);
	if (opened.error || !message.senderHandle) {
		return opened;
	}
	return { ...opened, senderHandleStatus: await checkSenderHandle(message, handles) };
}

async function openSignedMessage(
	message: Message,
	reader: { address: Address; domain: string } & AccountKeys,
	keySets: KeySetSource,
	identity: IdentityOptions | undefined
): Promise<OpenedMessage> {
	const readerKeys = reader.keySet;
	// everything the verdict depends on: every signed field, and whose keys read it
	const cacheID = JSON.stringify([
		message.domain,
		message.namespace,
		message.conversationID,
		message.messageID,
		message.sender,
		message.senderHandle,
		message.senderKeyRef,
		message.scheme,
		message.keyID,
		message.content,
		message.signature,
		reader.address,
		reader.domain,
		readerKeys.encryption.publicKey
	]);
	// a verdict the chain gave may change (an account revokes a key), and one opened without the
	// chain says nothing of a contract account: only what ecrecover decided is reused
	const cached = identity?.chain ? undefined : openedCache.get(cacheID);
	if (cached) {
		return cached;
	}
	const { content, ...rest } = message;
	const fail = (code: MessageErrorCode, text: string): OpenedMessage => ({
		...rest,
		error: { code, message: text }
	});
	const opened = await (async (): Promise<OpenedMessage> => {
		const unverified = () => fail('unverified', 'this message is not signed by its sender');
		const undecryptable = () =>
			fail('undecryptable', 'this message cannot be decrypted with this key set');

		if (!(MESSAGE_SCHEMES as readonly string[]).includes(message.scheme)) {
			// a later scheme (sender-key-v1, mls-v1) this client does not read
			return undecryptable();
		}
		const parsed = MessageSchema.safeParse(message);
		if (!parsed.success || message.domain !== reader.domain) {
			return unverified();
		}
		const valid = parsed.data;
		// a 1:1 conversationID names its two members (ADR-0008): the sender, as its handle, is one
		const members = membersOfConversationID(valid.conversationID);
		if (
			!members ||
			!members.some((member) =>
				sameMember(member, { account: valid.sender, handle: valid.senderHandle })
			)
		) {
			return unverified();
		}
		const senderKeySet = await fetchKeySet(keySets, valid.domain, valid.senderKeyRef);
		if (!senderKeySet) {
			return unverified();
		}
		const keyVerdict = await checkKeySet(
			senderKeySet,
			{ address: valid.sender, domain: valid.domain, keyRef: valid.senderKeyRef },
			identity
		);
		let revoked: { authorizedAtBlock?: number } | undefined;
		if (keyVerdict !== true) {
			// only a contract account's code refusing it now: anything else was never the sender's
			if (
				keyVerdict === false ||
				keyVerdict.reason !== 'not-authorized' ||
				keyVerdict.account !== 'contract' ||
				!(await hasCode(valid.sender, identity))
			) {
				return unverified();
			}
			revoked = await authorizedThen(senderKeySet, identity);
		}
		if (!(await verifyMessage(valid, senderKeySet.keySet.signing.publicKey))) {
			return unverified();
		}
		const shown = (text: string): OpenedMessage => ({
			...rest,
			content: text,
			...(revoked ? { senderKeyRevoked: revoked } : {})
		});
		if (valid.scheme === 'clear') {
			// a clear message is shown only to a member of its conversation: one the
			// server moved in from a conversation the reader is not in is refused, as
			// 0.5's recipient check did (an encrypted one is undecryptable there anyway)
			if (!members.some((member) => member.account === reader.address.toLowerCase())) {
				return unverified();
			}
			return shown(valid.content);
		}
		const keyRefs = keyRefsOfPairwiseKeyID(valid.keyID);
		const readerKeyRef = await keyRefOf(readerKeys);
		if (!keyRefs.includes(valid.senderKeyRef) || !keyRefs.includes(readerKeyRef)) {
			return undecryptable();
		}
		let otherEncryptionKey: PublicKey;
		if (readerKeyRef === valid.senderKeyRef) {
			const otherKeyRef = keyRefs[0] === readerKeyRef ? keyRefs[1] : keyRefs[0];
			const other = await fetchKeySet(keySets, valid.domain, otherKeyRef);
			if (!other || (await keyRefOf(other.keySet).catch(() => undefined)) !== otherKeyRef) {
				return undecryptable();
			}
			otherEncryptionKey = other.keySet.encryption.publicKey;
		} else {
			otherEncryptionKey = senderKeySet.keySet.encryption.publicKey;
		}
		try {
			const text = await decryptPairwise(
				valid,
				readerKeys.encryption.privateKey,
				otherEncryptionKey
			);
			return shown(text);
		} catch {
			return undecryptable();
		}
	})();
	if (!identity?.chain) {
		// a verdict the chain gave may change (an account revokes a key): only ecrecover's is kept
		openedCache.set(cacheID, opened);
	}
	return opened;
}

// ------------------------------------------------------------------------------------------------
// the room message (ADR-0009): signed by its sender, in clear
// ------------------------------------------------------------------------------------------------

/** A room message as the client shows it: its text, or why it cannot be shown. */
export type OpenedRoomMessage = Omit<RoomMessage, 'content'> &
	(
		| {
				content: string;
				error?: undefined;
				/**
				 * for a message whose `senderHandle` is set: the app's handle resolver's
				 * verdict (`HandleStatus`; `unchecked` without one), asked with the room's
				 * name as the scope's `namespace`. In a room whose contract names `(handle)`
				 * the server admitted the member as that handle; elsewhere it is the
				 * account's claim
				 */
				senderHandleStatus?: HandleStatus;
		  }
		| { content?: undefined; error: { code: 'unverified'; message: string } }
	);

const openedRoomCache = new Map<string, OpenedRoomMessage>();

/**
 * Check one room message: the sender's key set, fetched by `senderKeyRef`
 * through `getKeySet` (current or replaced), against its keyRef and the
 * sender's ownership proof (on the app's identity chain with `identity`); the
 * signature against its signing key; its domain the room's, and its room
 * `expected.room` when given (the room the reader is in: a message the server
 * moved in from another room verifies there, so the room must be checked
 * here). One that fails is
 * `unverified`, never thrown (a key set a contract account no longer accepts
 * included: rooms carry no "revoked since" marker). A `getKeySet` that throws,
 * an unreadable chain or a resolver that throws is no verdict: thrown.
 */
export async function openRoomMessage(
	message: RoomMessage,
	keySets: KeySetSource,
	identity?: IdentityOptions,
	handles?: HandleResolver,
	expected?: { room: string }
): Promise<OpenedRoomMessage> {
	if (expected && message.room !== expected.room) {
		const { content: _, ...rest } = message;
		return { ...rest, error: { code: 'unverified', message: 'this message is from another room' } };
	}
	const cacheID = JSON.stringify([
		message.domain,
		message.room,
		message.messageID,
		message.sender,
		message.senderHandle,
		message.senderKeyRef,
		message.content,
		message.signature
	]);
	let opened = identity?.chain ? undefined : openedRoomCache.get(cacheID);
	if (!opened) {
		const { content, ...rest } = message;
		const unverified = (): OpenedRoomMessage => ({
			...rest,
			error: { code: 'unverified', message: 'this message is not signed by its sender' }
		});
		opened = await (async (): Promise<OpenedRoomMessage> => {
			const parsed = RoomMessageSchema.safeParse(message);
			if (!parsed.success || parsed.data.domain !== domainOfRoom(parsed.data.room)) {
				return unverified();
			}
			const valid = parsed.data;
			const senderKeySet = await fetchKeySet(keySets, valid.domain, valid.senderKeyRef);
			if (!senderKeySet) {
				return unverified();
			}
			const verdict = await checkKeySet(
				senderKeySet,
				{ address: valid.sender, domain: valid.domain, keyRef: valid.senderKeyRef },
				identity
			);
			if (
				verdict !== true ||
				!(await verifyRoomMessage(valid, senderKeySet.keySet.signing.publicKey))
			) {
				return unverified();
			}
			return { ...rest, content };
		})();
		if (!identity?.chain) {
			openedRoomCache.set(cacheID, opened);
		}
	}
	if (opened.error || !message.senderHandle) {
		return opened;
	}
	return {
		...opened,
		senderHandleStatus: await checkSenderHandle({ ...message, namespace: message.room }, handles)
	};
}

/**
 * Whether `address` has code now on the identity chain: the revoked marker is
 * for a contract account only. delegated-identity (0.3.1) says `account:
 * 'contract'` only for an address with code at the check's block (a refused
 * ERC-6492 claim for one without is `'counterfactual'`, and a refusal whose
 * code read failed names no account: neither is ever marked); this reads the
 * code again now, as defence in depth. Throws
 * `IdentityChainUnavailableError` when the chain cannot say.
 */
async function hasCode(address: Address, identity: IdentityOptions | undefined): Promise<boolean> {
	if (!identity?.chain) {
		return false;
	}
	let code: string | undefined | null;
	try {
		code = await identity.chain.getCode(address);
	} catch {
		throw new IdentityChainUnavailableError();
	}
	return !(code === undefined || code === null || code === '' || code === '0x');
}

/**
 * A contract account refuses its key set now: did it accept it at the block the
 * server last found it accepted (`verifiedAtBlock`)? Asked of the chain (an
 * archive node, for an old block), so the server choosing the block cannot fake
 * it: `{authorizedAtBlock}` if so; `{}` (only the server's check vouches for
 * it) when there is no such block, the chain refuses it there or cannot say.
 */
async function authorizedThen(
	registered: RegisteredKeySet,
	identity: IdentityOptions | undefined
): Promise<{ authorizedAtBlock?: number }> {
	const block = registered.verifiedAtBlock;
	if (block === undefined || !Number.isSafeInteger(block) || block < 0) {
		return {};
	}
	const verdict = await checkOwnership(
		{
			address: registered.user,
			domain: registered.domain,
			keySet: registered.keySet,
			appOrigin: registered.appOrigin,
			ownershipSignature: registered.ownershipSignature
		},
		identity,
		BigInt(block)
	);
	return verdict.ok && verdict.via === 'contract' ? { authorizedAtBlock: block } : {};
}
