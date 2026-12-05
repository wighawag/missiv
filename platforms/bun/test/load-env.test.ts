/**
 * The CLI's environment, loaded the way the dev stacks of the template tree lay it out: a
 * `.env` that names its ports file in `LDENV_EXTRA_FILES` and builds a URL from a port there.
 * No port is opened: only the loading is exercised, in a scratch folder made the current directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'bun:test';
import {loadCliEnv} from '../src/load-env.js';

const KEYS = ['MISSIV_TEST_URL', 'PORT_MISSIV_TEST', 'LDENV_EXTRA_FILES', 'DB', 'SESSION_SECRET_TEST', 'MODE'];

let folder: string;
let cwd: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
	saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
	for (const key of KEYS) delete process.env[key];
	folder = fs.mkdtempSync(path.join(os.tmpdir(), 'missiv-bun-env-'));
	fs.writeFileSync(path.join(folder, 'ports.env'), 'PORT_MISSIV_TEST=8557\n');
	fs.writeFileSync(
		path.join(folder, '.env'),
		'LDENV_EXTRA_FILES=ports.env\nMISSIV_TEST_URL=http://127.0.0.1:${PORT_MISSIV_TEST}\nSESSION_SECRET_TEST=from-dot-env\n',
	);
	cwd = process.cwd();
	process.chdir(folder);
});

afterEach(() => {
	process.chdir(cwd);
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	fs.rmSync(folder, {recursive: true, force: true});
});

describe('the CLI environment', () => {
	it('expands a port from a file LDENV_EXTRA_FILES names', () => {
		loadCliEnv();
		expect(process.env.MISSIV_TEST_URL).toBe('http://127.0.0.1:8557');
	});

	it('leaves a value the environment already has', () => {
		process.env.MISSIV_TEST_URL = 'http://127.0.0.1:9999';
		loadCliEnv();
		expect(process.env.MISSIV_TEST_URL).toBe('http://127.0.0.1:9999');
	});

	it('lets a .env value win over the package .env.default', () => {
		fs.appendFileSync(path.join(folder, '.env'), 'DB=file:from-dot-env.db\n');
		loadCliEnv();
		expect(process.env.DB).toBe('file:from-dot-env.db');
	});

	it('reads .env above the package .env.default', () => {
		loadCliEnv();
		expect(process.env.SESSION_SECRET_TEST).toBe('from-dot-env');
		expect(process.env.DB).toBe(':memory:');
	});
});

describe('the missiv-bun bin', () => {
	// Bun loads a working directory's .env itself before any code runs, expanding ${VAR}
	// without the files LDENV_EXTRA_FILES names, and ldenv then keeps those values: the bin
	// turns Bun's loading off so ldenv is its one loader.
	it('runs bun with --no-env-file', () => {
		const firstLine = fs.readFileSync(path.join(import.meta.dirname, '../src/cli.ts'), 'utf-8').split('\n')[0];
		expect(firstLine).toBe('#!/usr/bin/env -S bun --no-env-file');
	});
});
