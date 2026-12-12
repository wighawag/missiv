// A room's history on Cloudflare (ADR-0009): the Room Durable Object's own
// SQLite, the shape of Node.js and Bun's `RoomMessages` table, so its writes
// are local to the room (the one place every message of it passes through)
// and share no writer with any other room. The room column keeps the contract
// the same as on SQL, though an object holds one room.
import {formatRoomMessage, type RoomAppendResult, type RoomHistory, type RoomMessageRow} from '@missiv/server';
import type {RoomMessage, RoomMessageToSend} from '@missiv/common';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
	room TEXT NOT NULL,
	seq INTEGER NOT NULL,
	messageID TEXT NOT NULL,
	sender TEXT NOT NULL,
	senderHandle TEXT NOT NULL,
	senderKeyRef TEXT NOT NULL,
	content TEXT NOT NULL,
	signature TEXT NOT NULL,
	serverTimestamp INTEGER NOT NULL,
	PRIMARY KEY (room, seq),
	UNIQUE (room, messageID)
);`;

/** `RoomHistory` on a Durable Object's SQLite: each call one synchronous step of the object. */
export class DurableObjectRoomHistory implements RoomHistory {
	constructor(private sql: SqlStorage) {
		sql.exec(SCHEMA);
	}

	async append(room: string, message: RoomMessageToSend, now: number, limit: number): Promise<RoomAppendResult> {
		const known = this.byMessageID(room, message.messageID);
		if (known) {
			return known.signature === message.signature
				? {status: 'duplicate', message: formatRoomMessage(known)}
				: {status: 'conflict'};
		}
		const last = this.sql
			.exec<{seq: number}>(`SELECT seq FROM messages WHERE room = ? ORDER BY seq DESC LIMIT 1`, room)
			.toArray()[0];
		const seq = Number(last?.seq ?? 0) + 1;
		this.sql.exec(
			`INSERT INTO messages (room, seq, messageID, sender, senderHandle, senderKeyRef, content, signature, serverTimestamp)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			room,
			seq,
			message.messageID,
			message.sender,
			message.senderHandle,
			message.senderKeyRef,
			message.content,
			message.signature,
			now,
		);
		if (limit > 0) {
			this.sql.exec(`DELETE FROM messages WHERE room = ? AND seq <= ?`, room, seq - limit);
		}
		return {status: 'appended', message: formatRoomMessage(this.byMessageID(room, message.messageID)!)};
	}

	async page(
		room: string,
		page: {before?: number; limit: number},
	): Promise<{messages: RoomMessage[]; hasMore: boolean}> {
		const rows = this.sql
			.exec<RoomMessageRow>(
				`SELECT * FROM messages WHERE room = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
				room,
				page.before ?? Number.MAX_SAFE_INTEGER,
				page.limit + 1,
			)
			.toArray();
		return {
			messages: rows
				.slice(0, page.limit)
				.map((row) => formatRoomMessage(row))
				.reverse(),
			hasMore: rows.length > page.limit,
		};
	}

	private byMessageID(room: string, messageID: string): RoomMessageRow | undefined {
		return this.sql
			.exec<RoomMessageRow>(`SELECT * FROM messages WHERE room = ? AND messageID = ?`, room, messageID)
			.toArray()[0];
	}
}
