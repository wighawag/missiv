// Rooms over a WebSocket (ADR-0009): a socket logged in by the user's Ed25519
// request signature over the socket's challenge, then room messages signed by
// the user's key set, as `@missiv/client`'s room store sends them.
import {domainOfRoom, newULID, serverOriginOf, signRoomMessage, type RoomServerFrame} from '@missiv/common';
import {keySetRef, signRequest} from 'delegated-identity';
import WebSocket from 'ws';
import type {TestUser} from '../../../client-server/test/setup.js';
import type {LoadUser, RoomConnection, Target} from './types.js';

export async function joinRoom(
	target: Target,
	user: LoadUser & TestUser,
	room: string,
	options?: {localAddress?: string},
): Promise<RoomConnection> {
	const wsURL = `${target.url.replace(/^http/, 'ws')}/api/public/room/${room}/ws`;
	const ws = new WebSocket(wsURL, options?.localAddress ? {localAddress: options.localAddress} : undefined);
	const messageListeners: ((text: string, at: number) => void)[] = [];
	const errorListeners: ((code: string) => void)[] = [];

	const loggedIn = new Promise<void>((resolve, reject) => {
		ws.on('error', reject);
		ws.on('close', () => reject(new Error(`room socket closed before login`)));
		ws.on('message', async (raw) => {
			const receivedAt = performance.now();
			const raw_ = raw.toString();
			if (raw_ === 'pong') return;
			const msg = JSON.parse(raw_) as RoomServerFrame;
			if (msg.type === 'challenge') {
				const signature = await signRequest(
					{serverOrigin: serverOriginOf(wsURL), method: 'GET', path: new URL(wsURL).pathname, body: msg.challenge},
					user.keySet.signing.privateKey,
				);
				ws.send(JSON.stringify({type: 'login', address: user.address, signature}));
			} else if (msg.type === 'joined') {
				if (msg.address === user.address) {
					resolve();
				}
			} else if (msg.type === 'error') {
				const code = msg.code || 'error';
				errorListeners.forEach((l) => l(code));
				reject(new Error(`room refused the login: ${msg.error}`));
			} else if (msg.type === 'message') {
				messageListeners.forEach((l) => l(msg.message.content, receivedAt));
			}
		});
	});
	await loggedIn;

	const senderKeyRef = await keySetRef({
		signing: {publicKey: user.keySet.signing.publicKey},
		encryption: {publicKey: user.keySet.encryption.publicKey},
	});
	const connection: RoomConnection = {
		send(text) {
			const message = {
				domain: domainOfRoom(room),
				room,
				messageID: newULID(),
				sender: user.address,
				senderHandle: '',
				senderKeyRef,
				content: text,
			};
			signRoomMessage(message, user.keySet.signing.privateKey).then(
				(signature) => ws.send(JSON.stringify({type: 'message', message: {...message, signature}})),
				(err) => errorListeners.forEach((l) => l(`sign: ${err}`)),
			);
		},
		onMessage(listener) {
			messageListeners.push(listener);
		},
		onError(listener) {
			errorListeners.push(listener);
		},
		close() {
			return new Promise((resolve) => {
				if (ws.readyState === WebSocket.CLOSED) {
					resolve();
					return;
				}
				ws.once('close', () => resolve());
				ws.close();
			});
		},
	};
	return connection;
}
