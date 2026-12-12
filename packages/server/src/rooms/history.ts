// A room's history (ADR-0009): its messages under a seq per room, from 1, with
// the server's time, kept to a bound per room. The `Room` speaks only this
// port; Node.js and Bun implement it on their SQL database (`SQLRoomHistory`,
// table `RoomMessages`), Cloudflare on each Room Durable Object's own SQLite
// (`platforms/cf-worker`). One contract suite (`test/room-history-contract.ts`)
// runs against every implementation.
import type {RemoteSQL} from 'remote-sql';
import {domainOfRoom, type RoomMessage, type RoomMessageToSend} from '@missiv/common';
import {MissivError} from '../errors.js';

export type RoomAppendResult =
	/** stored under the next seq */
	| {status: 'appended'; message: RoomMessage}
	/** a retry: this messageID is stored with the same signature */
	| {status: 'duplicate'; message: RoomMessage}
	/** this messageID is stored with another signature */
	| {status: 'conflict'};

export interface RoomHistory {
	/**
	 * Append a message checked by the caller (signature, window, sender) to
	 * `room`: dedup by messageID, the next seq, then keep the newest `limit`
	 * messages of the room (0 keeps every one).
	 */
	append(room: string, message: RoomMessageToSend, now: number, limit: number): Promise<RoomAppendResult>;
	/** a page of `room`, in seq order: the newest `limit`, or the `limit` before `before`; `hasMore` when older remain */
	page(room: string, page: {before?: number; limit: number}): Promise<{messages: RoomMessage[]; hasMore: boolean}>;
}

/** A row of `RoomMessages` (and of a Room Durable Object's `messages`). */
export type RoomMessageRow = {
	room: string;
	seq: number;
	messageID: string;
	sender: `0x${string}`;
	senderHandle: string;
	senderKeyRef: `0x${string}`;
	content: string;
	signature: `0x${string}`;
	serverTimestamp: number;
};

export function formatRoomMessage(row: RoomMessageRow): RoomMessage {
	return {
		domain: domainOfRoom(row.room),
		room: row.room,
		messageID: row.messageID,
		sender: row.sender,
		senderHandle: row.senderHandle,
		senderKeyRef: row.senderKeyRef,
		content: row.content,
		signature: row.signature,
		seq: Number(row.seq),
		serverTimestamp: Number(row.serverTimestamp),
	};
}

/** Above every seq: the open end of a page. */
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;

/**
 * `RoomHistory` on one SQL database (Node.js's libSQL, Bun's bun:sqlite): an
 * append is one transaction of four key lookups (the dedup read, the insert
 * under the next seq, the prune below the bound, the read of what is stored).
 */
export class SQLRoomHistory implements RoomHistory {
	constructor(private db: RemoteSQL) {}

	async append(room: string, message: RoomMessageToSend, now: number, limit: number): Promise<RoomAppendResult> {
		const [before, , , after] = await this.db.batch([
			this.db
				.prepare(`SELECT seq, signature FROM RoomMessages WHERE room = ?1 AND messageID = ?2`)
				.bind(room, message.messageID),
			this.db
				.prepare(
					`INSERT INTO RoomMessages (room, seq, messageID, sender, senderHandle, senderKeyRef, content, signature, serverTimestamp)
					SELECT ?1, COALESCE((SELECT seq FROM RoomMessages WHERE room = ?1 ORDER BY seq DESC LIMIT 1), 0) + 1,
						?2, ?3, ?4, ?5, ?6, ?7, ?8
					WHERE true
					ON CONFLICT (room, messageID) DO NOTHING`,
				)
				.bind(
					room,
					message.messageID,
					message.sender,
					message.senderHandle,
					message.senderKeyRef,
					message.content,
					message.signature,
					now,
				),
			// keep the newest `limit` (0: every one)
			this.db
				.prepare(
					`DELETE FROM RoomMessages WHERE room = ?1 AND ?2 > 0
					AND seq <= (SELECT seq FROM RoomMessages WHERE room = ?1 ORDER BY seq DESC LIMIT 1) - ?2`,
				)
				.bind(room, limit),
			this.db.prepare(`SELECT * FROM RoomMessages WHERE room = ?1 AND messageID = ?2`).bind(room, message.messageID),
		]);
		const stored = after.results[0] as RoomMessageRow | undefined;
		if (!stored) {
			// pruned at once (a limit below one) or never stored
			throw new MissivError('internal', 'the room message was not stored');
		}
		if (stored.signature !== message.signature) {
			return {status: 'conflict'};
		}
		return {status: before.results.length > 0 ? 'duplicate' : 'appended', message: formatRoomMessage(stored)};
	}

	async page(
		room: string,
		page: {before?: number; limit: number},
	): Promise<{messages: RoomMessage[]; hasMore: boolean}> {
		const {results} = await this.db
			.prepare(`SELECT * FROM RoomMessages WHERE room = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3`)
			.bind(room, page.before ?? MAX_INTEGER, page.limit + 1)
			.all<RoomMessageRow>();
		const rows = results.slice(0, page.limit).map(formatRoomMessage);
		return {messages: rows.reverse(), hasMore: results.length > page.limit};
	}
}
