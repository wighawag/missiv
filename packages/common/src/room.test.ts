// The room message (ADR-0009) pinned by a test vector: its signing payload and
// Ed25519 signature for fixed keys; then what verification refuses.
import {ed25519} from '@noble/curves/ed25519';
import {bytesToHex, hexToBytes} from '@noble/hashes/utils';
import {deriveKeySet} from 'delegated-identity';
import {describe, expect, it} from 'vitest';
import {
	domainOfRoom,
	RoomClientFrameSchema,
	roomMessageSigningPayload,
	signRoomMessage,
	verifyRoomMessage,
	type RoomMessageToSign,
} from './room.js';

const alice = deriveKeySet(`0x${'11'.repeat(32)}`);
const bob = deriveKeySet(`0x${'22'.repeat(32)}`);
const ROOM = '@example.com!1:0x0000000000000000000000000000000000000001:0x12345678(address)(handle):0x01';

const message: RoomMessageToSign = {
	domain: 'example.com',
	room: ROOM,
	messageID: '01JDQ4ZK8Y3V5W6X7Y8Z9A0B1C',
	sender: `0x${'a'.repeat(40)}`,
	senderHandle: 'e-1',
	senderKeyRef: '0x34b33c375e48d0a74fbd42558a88d43034a54317f31c9c1b9970d4f40d097e2c',
	content: 'hello faction',
};

const VECTOR = {
	payload: [
		'missiv room message',
		'domain: example.com',
		`room: ${ROOM}`,
		'id: 01JDQ4ZK8Y3V5W6X7Y8Z9A0B1C',
		'sender: 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
		'senderHandle: e-1',
		'senderKey: 0x34b33c375e48d0a74fbd42558a88d43034a54317f31c9c1b9970d4f40d097e2c',
		'content: 0x6f1a20314212be077690fa332c9686ddf0d6bbd95be3233ad5d3f165f8b130a0',
	].join('\n'),
	signature:
		'0x9cf8a2eface52119ff6501a462140e111e19af20e19cb7d427a71bd379025e556523a812a98416a2ebf8de0b1baa723f667b13e90cfac3bd1675487830f1df06',
};

describe('the room message test vector', () => {
	it('gives the pinned payload and signature, which any Ed25519 implementation verifies', async () => {
		expect(await roomMessageSigningPayload(message)).toBe(VECTOR.payload);
		expect(await signRoomMessage(message, alice.signing.privateKey)).toBe(VECTOR.signature);
		expect(
			ed25519.verify(
				hexToBytes(VECTOR.signature.slice(2)),
				new TextEncoder().encode(VECTOR.payload),
				hexToBytes(alice.signing.publicKey.slice(2)),
			),
		).toBe(true);
		expect(
			`0x${bytesToHex(ed25519.sign(new TextEncoder().encode(VECTOR.payload), hexToBytes(alice.signing.privateKey.slice(2))))}`,
		).toBe(VECTOR.signature);
	});
});

describe('a room message signature', () => {
	it("verifies for the sender's key only, and for none once anything signed changes", async () => {
		const signed = {...message, signature: await signRoomMessage(message, alice.signing.privateKey)};
		expect(await verifyRoomMessage(signed, alice.signing.publicKey)).toBe(true);
		expect(await verifyRoomMessage(signed, bob.signing.publicKey)).toBe(false);
		for (const moved of [
			{...signed, room: '@example.com'},
			{...signed, domain: 'other.com'},
			{...signed, messageID: '01JDQ4ZK8Y3V5W6X7Y8Z9A0B1D'},
			{...signed, sender: `0x${'b'.repeat(40)}` as const},
			{...signed, senderHandle: 'e-2'},
			{...signed, senderHandle: ''},
			{...signed, senderKeyRef: `0x${'00'.repeat(32)}` as const},
			{...signed, content: 'hello faction!'},
		]) {
			expect(await verifyRoomMessage(moved, alice.signing.publicKey)).toBe(false);
		}
	});

	it('refuses a malformed message, signature or key without throwing, and is never computed over a newline', async () => {
		const signed = {...message, signature: await signRoomMessage(message, alice.signing.privateKey)};
		expect(await verifyRoomMessage({...signed, signature: '0x00'}, alice.signing.publicKey)).toBe(false);
		expect(await verifyRoomMessage(signed, '0x1234')).toBe(false);
		await expect(signRoomMessage({...message, room: '@a\nb'}, alice.signing.privateKey)).rejects.toThrow();
		await expect(signRoomMessage({...message, senderHandle: 'a.b'}, alice.signing.privateKey)).rejects.toThrow();
	});
});

describe('the room frames', () => {
	it('parse the client frames, and name a room domain', () => {
		expect(RoomClientFrameSchema.safeParse({type: 'history', before: 3, limit: 100}).success).toBe(true);
		expect(RoomClientFrameSchema.safeParse({type: 'history', limit: 101}).success).toBe(false);
		expect(RoomClientFrameSchema.safeParse({type: 'login', address: message.sender, signature: 'x'}).success).toBe(
			true,
		);
		expect(RoomClientFrameSchema.safeParse({type: 'message'}).success).toBe(false);
		expect(domainOfRoom(ROOM)).toBe('example.com');
		expect(domainOfRoom('@example.com')).toBe('example.com');
	});
});
