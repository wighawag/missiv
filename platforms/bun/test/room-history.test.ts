// The room history contract on bun:sqlite (the Bun platform's database), in
// memory. Run by `bun test` (this package's `test`).
import {describe, it, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {migrate, SQLRoomHistory} from '@missiv/server';
import {RemoteBunSQL} from '../src/remote-sql-bun/index.js';
import {roomHistoryContract} from '../../../packages/server/test/room-history-contract.js';

let shared: Promise<SQLRoomHistory> | undefined;

roomHistoryContract(
	{
		name: 'SQL on bun:sqlite',
		history() {
			shared ??= (async () => {
				const db = new RemoteBunSQL(new Database(':memory:', {strict: true}));
				await migrate(db);
				return new SQLRoomHistory(db);
			})();
			return shared;
		},
	},
	{describe, it, expect},
);
