// The room message and the room socket's frames (ADR-0009). A room message is
// signed once by its sender's Ed25519 signing key, over `missiv room message`
// and its scope (domain, room), its messageID (the client's ULID), its sender
// (account and handle, ADR-0008), its key set and its content's SHA-256, so a
// message moved to another room, sender or messageID, or with another content,
// verifies for none of them. The server checks it before storing (a write
// filter); every reader checks it again (ADR-0003). Its content is in clear:
// a room is gated, not encrypted (ADR-0002).
import {z} from 'zod';
import {bytesToHex, hexToBytes} from '@noble/hashes/utils';
import {ed25519Sign, ed25519Verify, sha256} from 'delegated-identity/ed25519';
import {MessageIDSchema, MessageSignatureHexSchema} from './message.js';

type Hex = `0x${string}`;

/** The longest room content the schema accepts (a deployment's `ROOM_MESSAGE_MAX_LENGTH` is at most this). */
export const MAX_ROOM_CONTENT_LENGTH = 16384;
/** How many messages a `history` frame answers at most; the newest page sent on joining is `ROOM_JOIN_PAGE`. */
export const MAX_ROOM_HISTORY_PAGE = 100;
export const ROOM_JOIN_PAGE = 50;

/** A room's name: `@<domain>` or `@<domain>!<authorization>`, printable ASCII without space (so no newline). */
export const RoomNameSchema = z
	.string()
	.min(2)
	.max(2048)
	.regex(/^@[\x21-\x7e]+$/, 'expected a room name (@<domain>[!<authorization>], printable ASCII)');
const DomainSchema = z
	.string()
	.min(1)
	.max(253)
	.regex(/^[\x21-\x7e]+$/, 'expected a domain (printable ASCII, no space)');
const AccountSchema = z.custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-f]{40}$/.test(v), {
	message: 'expected an address as lowercase 0x-prefixed hex',
});
const HandleSchema = z.string().regex(/^[0-9A-Za-z_-]{0,64}$/, 'expected a handle (up to 64 of [0-9A-Za-z_-])');
const KeyRefSchema = z.custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v), {
	message: 'expected a keyRef (32 bytes as lowercase 0x-prefixed hex)',
});

/** The domain a room name names (`@<domain>` or `@<domain>!...`). */
export function domainOfRoom(room: string): string {
	return room.slice(1).split('!')[0];
}

/** A room message as its sender signs it. */
export const RoomMessageToSignSchema = z.object({
	domain: DomainSchema,
	room: RoomNameSchema,
	messageID: MessageIDSchema,
	sender: AccountSchema,
	senderHandle: HandleSchema,
	/** the keyRef of the sender's key set that signs it (`getKeySet` answers it after a replacement too) */
	senderKeyRef: KeyRefSchema,
	content: z.string().max(MAX_ROOM_CONTENT_LENGTH),
});
export type RoomMessageToSign = z.infer<typeof RoomMessageToSignSchema>;

/** A room message as sent: signed. */
export const RoomMessageToSendSchema = RoomMessageToSignSchema.extend({signature: MessageSignatureHexSchema});
export type RoomMessageToSend = z.infer<typeof RoomMessageToSendSchema>;

/** A room message as stored and relayed: as sent, with its place in the room and the server's time. */
export const RoomMessageSchema = RoomMessageToSendSchema.extend({
	seq: z.number().int().positive(),
	serverTimestamp: z.number().int().nonnegative(),
});
export type RoomMessage = z.infer<typeof RoomMessageSchema>;

const utf8 = new TextEncoder();

/**
 * What a sender's signing key signs for a room message (Ed25519 over its UTF-8
 * bytes): `missiv room message`, then `domain`, `room`, `id`, `sender`,
 * `senderHandle`, `senderKey`, and `content: 0x<SHA-256 of the content>`,
 * joined with `\n`; every field is validated to hold no newline. Its purpose
 * line sets it apart from a direct message's and from a request's. Throws on a
 * message that is not valid.
 */
export async function roomMessageSigningPayload(message: RoomMessageToSign): Promise<string> {
	const parsed = RoomMessageToSignSchema.safeParse(message);
	if (!parsed.success) {
		throw new Error(`not a valid room message: ${parsed.error.issues.map((i) => i.message).join(', ')}`);
	}
	const m = parsed.data;
	const contentHash = bytesToHex(await sha256(utf8.encode(m.content)));
	return [
		'missiv room message',
		`domain: ${m.domain}`,
		`room: ${m.room}`,
		`id: ${m.messageID}`,
		`sender: ${m.sender}`,
		`senderHandle: ${m.senderHandle}`,
		`senderKey: ${m.senderKeyRef}`,
		`content: 0x${contentHash}`,
	].join('\n');
}

function toBytes(key: Uint8Array | string): Uint8Array {
	return typeof key === 'string' ? hexToBytes(key.startsWith('0x') ? key.slice(2) : key) : key;
}

/** Sign a room message with the sender's Ed25519 signing private key: `0x` + the 64-byte signature. */
export async function signRoomMessage(
	message: RoomMessageToSign,
	signingPrivateKey: Uint8Array | string,
): Promise<Hex> {
	const seed = toBytes(signingPrivateKey);
	if (seed.length !== 32) {
		throw new Error(`an Ed25519 private key is 32 bytes, got ${seed.length}`);
	}
	return `0x${bytesToHex(await ed25519Sign(utf8.encode(await roomMessageSigningPayload(message)), seed))}`;
}

/**
 * Whether `signingPublicKey` signed this room message. False on an invalid
 * message, a malformed signature or key, never a throw.
 */
export async function verifyRoomMessage(message: RoomMessageToSend, signingPublicKey: string): Promise<boolean> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(signingPublicKey)) {
		return false;
	}
	const parsed = RoomMessageToSendSchema.safeParse(message);
	if (!parsed.success) {
		return false;
	}
	try {
		return await ed25519Verify(
			hexToBytes(parsed.data.signature.slice(2)),
			utf8.encode(await roomMessageSigningPayload(parsed.data)),
			hexToBytes(signingPublicKey.slice(2)),
		);
	} catch {
		return false;
	}
}

// ------------------------------------------------------------------------------------------------
// the room socket's frames (ADR-0009 decision 6); the heartbeat's `ping` / `pong` are text frames
// ------------------------------------------------------------------------------------------------

/**
 * What a client sends: `login` (the challenge signed by the key set's signing
 * key, delegated-identity's Ed25519 request envelope: the server's origin,
 * method GET, the room's path; as `handle`, '' by default), `logout`, a signed
 * `message`, and `history` (the page before `before`, the newest without it).
 */
export const RoomClientFrameSchema = z.discriminatedUnion('type', [
	z.object({type: z.literal('login'), address: AccountSchema, handle: HandleSchema.optional(), signature: z.string()}),
	z.object({type: z.literal('logout')}),
	z.object({type: z.literal('message'), message: RoomMessageToSendSchema}),
	z.object({
		type: z.literal('history'),
		before: z.number().int().positive().optional(),
		limit: z.number().int().min(1).max(MAX_ROOM_HISTORY_PAGE).optional(),
	}),
]);
export type RoomClientFrame = z.infer<typeof RoomClientFrameSchema>;

/** A session in the room's roster: an account as a handle (ADR-0008), on one socket (`id`). */
export type RoomMember = {address: Hex; handle: string; id: string; publicKey: Hex};

/**
 * What the server sends: the socket's `challenge` (and its session `id`),
 * `joined` / `quit` of a session, each new `message`, a `history` page (the
 * newest on joining, then each answered `history`, in seq order), and `error`
 * (with the `messageID` of a message it refused).
 */
export type RoomServerFrame =
	| {type: 'challenge'; challenge: string; id: string}
	| ({type: 'joined'} & RoomMember)
	| {type: 'quit'; address: Hex; handle: string; id: string}
	| {type: 'message'; message: RoomMessage}
	| {type: 'history'; messages: RoomMessage[]; hasMore: boolean; before?: number}
	| {type: 'error'; error: string; code?: string; messageID?: string; details?: unknown};
