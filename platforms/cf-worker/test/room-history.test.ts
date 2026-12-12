// The room history contract (`packages/server/test/room-history-contract.ts`)
// on a Room Durable Object's own SQLite, on the Workers runtime: each call runs
// inside the room's object, on its storage, as the room calls it.
import {env, runInDurableObject} from 'cloudflare:test';
import {describe, it, expect} from 'vitest';
import type {RoomHistory} from '@missiv/server';
import {DurableObjectRoomHistory} from '../src/rooms.js';
import type {CloudflareWorkerEnv} from '../src/env.js';
import {roomHistoryContract} from '../../../packages/server/test/room-history-contract.js';

const rooms = (env as CloudflareWorkerEnv).ROOMS;

roomHistoryContract(
	{
		name: "a Room Durable Object's SQLite on the Workers runtime",
		async history(): Promise<RoomHistory> {
			const stub = rooms.get(rooms.idFromName('room-history-contract'));
			const inRoom = <T>(f: (history: RoomHistory) => Promise<T>) =>
				runInDurableObject(stub, (_instance, state) => f(new DurableObjectRoomHistory(state.storage.sql)));
			return {
				append: (room, message, now, limit) => inRoom((history) => history.append(room, message, now, limit)),
				page: (room, page) => inRoom((history) => history.page(room, page)),
			};
		},
	},
	{describe, it, expect},
);
