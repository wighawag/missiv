// The room history contract on libSQL (the Node.js platform's database), in memory.
import {describe, it, expect} from 'vitest';
import {createClient} from '@libsql/client';
import {RemoteLibSQL} from 'remote-sql-libsql';
import {migrate} from '../src/schema/migrate.js';
import {SQLRoomHistory} from '../src/rooms/history.js';
import {roomHistoryContract} from './room-history-contract.js';

let shared: Promise<SQLRoomHistory> | undefined;

roomHistoryContract(
	{
		name: 'SQL on libSQL',
		history() {
			shared ??= (async () => {
				const db = new RemoteLibSQL(createClient({url: ':memory:'}));
				await migrate(db);
				return new SQLRoomHistory(db);
			})();
			return shared;
		},
	},
	{describe, it, expect},
);
