#!/usr/bin/env -S bun --no-env-file
import 'named-logs-context';
import {createBunServer} from './server.js';
import fs from 'node:fs';
import path from 'node:path';
import {Command} from 'commander';
import {loadCliEnv} from './load-env.js';
import {BunEnv} from './env.js';

const __dirname = import.meta.dirname;

try {
	loadCliEnv();
} catch (err) {
	// an env file ldenv refuses: its message names the file and the line
	console.error(`missiv-bun: ${(err as Error).message}`);
	process.exit(1);
}

async function main() {
	const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf-8'));
	const program = new Command();

	program
		.name('missiv-bun')
		.version(pkg.version)
		.usage(`missiv-bun [--port 2000]  (env: DB, a sqlite path, :memory: by default)`)
		.description('run missiv on bun')
		.option('-p, --port <port>');

	program.parse(process.argv);

	const options: {port?: string} = program.opts();
	const port = options.port ? parseInt(options.port) : 2000;

	const env = process.env as BunEnv;
	const {app, websocket} = await createBunServer({db: env.DB || ':memory:', env});

	Bun.serve({port, fetch: app.fetch, websocket});
	console.log(`Server is running on :${port}`);
}

main();
