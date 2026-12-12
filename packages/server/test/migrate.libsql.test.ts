// Migration 0006_member_handles (ADR-0008) on a database made before it (the
// migrations up to 0005 applied, with registrations and direct messages), on
// libSQL in memory: the direct-messaging tables are made again keyed by member
// (missiv had no users: their 0.6 rows, whose conversationIDs name no handle,
// are dropped), the key directory is kept, and the stores run on the result.
import {describe, it, expect} from 'vitest';
import {createClient} from '@libsql/client';
import {RemoteLibSQL} from 'remote-sql-libsql';
import {conversationIDOf, newULID} from '@missiv/common';
import migrations from '../src/schema/ts/migrations.sql.js';
import {migrate, splitStatements} from '../src/schema/migrate.js';
import {createSQLStores} from '../src/stores/sql/index.js';

const DOMAIN = 'migrate.test';
const NAMESPACE = 'ns';
const USER = `0x${'ab'.repeat(20)}` as const;
const OTHER_USER = `0x${'cd'.repeat(20)}` as const;
const KEY_REF = `0x${'33'.repeat(32)}` as const;

/** a database as 0005 left it: the migrations before 0006 applied and recorded, as `migrate` does */
async function databaseBefore0006() {
	const db = new RemoteLibSQL(createClient({url: ':memory:'}));
	await db
		.prepare(
			'CREATE TABLE IF NOT EXISTS _missiv_migrations (name TEXT NOT NULL PRIMARY KEY, appliedAt INTEGER NOT NULL)',
		)
		.all();
	for (const migration of migrations.filter((m) => m.name < '0006')) {
		for (const statement of splitStatements(migration.sql)) {
			await db.prepare(statement).all();
		}
		await db
			.prepare('INSERT INTO _missiv_migrations (name, appliedAt) VALUES (?1, ?2)')
			.bind(migration.name, Date.now())
			.all();
	}
	return db;
}

describe('migration 0006_member_handles on a database made before it', () => {
	it('makes the direct-messaging tables again, keyed by member, and keeps the key directory', async () => {
		const db = await databaseBefore0006();
		const before = createSQLStores(db);
		await before.keys.register(USER, KEY_REF, 1, {
			type: 'register',
			domain: DOMAIN,
			appOrigin: `https://${DOMAIN}`,
			address: USER,
			keySet: {signing: {publicKey: `0x${'01'.repeat(32)}`}, encryption: {publicKey: `0x${'02'.repeat(32)}`}},
			ownershipSignature: `0x${'11'.repeat(65)}`,
		});
		// a 0.6 inbox row (no handle)
		await db
			.prepare(
				`INSERT INTO Inbox (user, domain, namespace, conversationID, status, lastSeq, lastReadSeq, lastMessageAt, version)
				VALUES (?1, ?2, ?3, ?4, 2, 1, 1, 1000, 1)`,
			)
			.bind(USER, DOMAIN, NAMESPACE, `${OTHER_USER}${USER}`)
			.all();

		expect(await migrate(db)).toEqual(['0006_member_handles', '0007_room_messages']);
		// applied once: a second start has nothing to do
		expect(await migrate(db)).toEqual([]);

		const stores = createSQLStores(db);
		expect((await stores.keys.getDomainUser(DOMAIN, USER)).domainUser?.keyRef).toBe(KEY_REF);
		expect(await stores.inbox.changes(USER, DOMAIN, {since: 0, limit: 10})).toEqual({version: 0, unchanged: true});

		// the stores run on the new tables: a message between two handles of one account
		const from = {account: USER, handle: 'e1'};
		const to = {account: USER, handle: 'e2'};
		const result = await stores.conversations.append(
			{
				domain: DOMAIN,
				namespace: NAMESPACE,
				conversationID: conversationIDOf([from, to]),
				messageID: newULID(),
				sender: USER,
				senderHandle: 'e1',
				senderKeyRef: KEY_REF,
				scheme: 'clear',
				keyID: null,
				content: 'hello',
				signature: `0x${'11'.repeat(64)}`,
			},
			{sender: from, recipient: to},
			2_000,
		);
		expect(result.status).toBe('appended');
		const listed = await stores.inbox.listConversations(USER, {domain: DOMAIN, namespace: NAMESPACE}, {limit: 10});
		expect(listed.conversations.map((c) => c.handle).sort()).toEqual(['e1', 'e2']);
	});
});
