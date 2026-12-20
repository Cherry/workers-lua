import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { describe, expect, it } from 'vitest';

import { build } from '../src/build.js';
import { init } from '../src/init.js';
import { runTests } from '../src/test.js';

import type { TestResult } from '../src/test.js';

const root = path.resolve(import.meta.dirname, '..');
const fixture = path.join(import.meta.dirname, 'fixtures', 'lua-tests');

function byName(results: TestResult[]): Record<string, TestResult> {
	return Object.fromEntries(results.map(result => [result.name, result]));
}

describe('workers-lua test', () => {
	it('runs the tests beside the sources and in test/, inside the Worker', async () => {
		const { files, results } = await runTests({ root: fixture });
		expect(files).toEqual(['src/greet.test.lua', 'test/api.test.lua', 'test/broken.test.lua']);
		const named = byName(results);
		for (const name of ['greets by name', 'api > turns a string result into a Response', 'api > compares JavaScript values by content', 'api > reaches the bindings', 'api > ran the hooks around each test']) {
			expect(named[name], name).toMatchObject({ ok: true });
		}
		expect(named['greets by name']?.file).toBe('src/greet.test.lua');
	});

	it('reports where each failure was raised in the test', async () => {
		const { results } = await runTests({ root: fixture });
		const named = byName(results);
		expect(named['api > fails a deep mismatch']).toEqual({
			file: 'test/api.test.lua',
			name: 'api > fails a deep mismatch',
			ok: false,
			error: 'test/api.test.lua:7: expected { a = 1, list = { 1, 2 } } to equal { a = 1, list = { 1, 3 } }',
			frames: ['test/api.test.lua:7', 'test/api.test.lua:41'],
		});
		expect(named['api > fails a raised error']?.error).toBe('test/api.test.lua:46: attempt to index a nil value (local \'missing\')');
		expect(named['api > fails a negated matcher']?.error).toBe('test/api.test.lua:50: expected "abc" not to contain "b"');
		expect(named['api > fails the wrong error']?.error).toBe('test/api.test.lua:56: expected the function to throw "bang", but it threw "test/api.test.lua:55: boom"');
		expect(named['loading the file']).toMatchObject({ file: 'test/broken.test.lua', ok: false, error: 'test/broken.test.lua:1: could not set up' });
	});

	it('bundles the npm packages the Worker and its tests require', async () => {
		const { results } = await runTests({ root: path.join(import.meta.dirname, 'fixtures', 'packages') });
		expect(results.map(({ name, ok, error }) => {
			return { name, ok, error };
		})).toEqual([
			{ name: 'packages > are required by the Worker', ok: true },
			{ name: 'packages > are required by a test', ok: true },
		]);
	});

	it('runs only the tests whose names contain the filter', async () => {
		const { results } = await runTests({ root: fixture, filter: 'bindings' });
		expect(results.map(result => result.name)).toEqual(['loading the file', 'api > reaches the bindings']);
	});

	it('passes the test init scaffolds', async () => {
		// under the repository, so wrangler resolves from its node_modules
		const dir = path.join(root, '.cache', 'init-test');
		fs.rmSync(dir, { recursive: true, force: true });
		init(dir);
		try {
			const { results } = await runTests({ root: dir });
			expect(results).toEqual([expect.objectContaining({ file: 'test/main.test.lua', ok: true })]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('passes the test init --cf scaffolds', async () => {
		const dir = path.join(root, '.cache', 'init-cf-test');
		fs.rmSync(dir, { recursive: true, force: true });
		const written = init(dir, { cf: true });
		expect(written).toContain('cloudflare.config.ts');
		expect(written).not.toContain('wrangler.jsonc');
		try {
			const { results } = await runTests({ root: dir });
			expect(results).toEqual([expect.objectContaining({ file: 'test/main.test.lua', ok: true })]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('runs Lua tests against cloudflare.config.ts with bindings, ctx.exports DOs and D1 migrations', async () => {
		const dir = path.join(root, '.cache', 'cf-lua-tests');
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'cloudflare.config.ts'), [
			'import { bindings, defineConfig, exports } from "cf/config";',
			'export default defineConfig(({ mode }) => ({',
			'\tworker: {',
			'\t\tname: "cf-lua-tests",',
			'\t\tcompatibilityDate: "2026-12-01",',
			'\t\tentrypoint: "./build/worker.js",',
			'\t\tenv: {',
			'\t\t\tGREETING: bindings.text(mode ?? "hello"),',
			'\t\t\tSECRET: bindings.secret(),',
			'\t\t\tKV: bindings.kv(),',
			'\t\t\tDB: bindings.d1(),',
			'\t\t},',
			'\t\texports: {',
			'\t\t\tCounter: exports.durableObject({ storage: "sqlite" }),',
			'\t\t},',
			'\t},',
			'}));',
		].join('\n'));
		fs.writeFileSync(path.join(dir, '.dev.vars'), 'SECRET=base\n');
		fs.writeFileSync(path.join(dir, '.dev.vars.staging'), '# comment\nexport SECRET="top=secret"\n');
		fs.writeFileSync(path.join(dir, 'migrations', '0001_init.sql'), [
			'-- create items',
			'/* block comment; with semicolon */',
			'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);',
			'CREATE TRIGGER audit AFTER INSERT ON items BEGIN SELECT CASE WHEN NEW.id > 0 THEN 1 END; SELECT 2; END;',
			'INSERT INTO items (name) VALUES (\'it\'\'s;lua\');',
		].join('\n'));
		fs.writeFileSync(path.join(dir, 'src', 'main.lua'), [
			'local worker = require(\'worker\')',
			'local toml = require(\'npm:smol-toml\')',
			'local Counter = worker.DurableObject()',
			'function Counter:bump()',
			'\tlocal n = (self.ctx.storage:get(\'n\') or 0) + 1',
			'\tself.ctx.storage:put(\'n\', n)',
			'\treturn n',
			'end',
			'return {',
			'\tfetch = function(_, env, ctx)',
			'\t\tenv.KV:put(\'k\', env.GREETING .. \':\' .. env.SECRET)',
			'\t\tlocal row = env.DB:prepare(\'SELECT name FROM items LIMIT 1\'):first()',
			'\t\tlocal count = ctx.exports.Counter:getByName(\'a\'):bump()',
			'\t\tlocal parsed = toml.parse(\'ok = true\')',
			'\t\treturn worker.Response.json({ kv = env.KV:get(\'k\'), item = row.name, count = count, ok = parsed.ok })',
			'\tend,',
			'\tCounter = Counter,',
			'}',
		].join('\n'));
		fs.writeFileSync(path.join(dir, 'test', 'main.test.lua'), [
			'local test = require(\'worker.test\')',
			'test.it(\'reaches bindings, exports, npm and D1\', function()',
			'\tlocal res = test.fetch(\'/\')',
			'\ttest.expect(res:json()):toEqual({ kv = \'staging:top=secret\', item = \'it\\\'s;lua\', count = 1, ok = true })',
			'end)',
			'test.it(\'other test\', function()',
			'\ttest.expect(1):toBe(1)',
			'end)',
		].join('\n'));
		try {
			const { results } = await runTests({ root: dir, mode: 'staging', filter: 'exports' });
			expect(results).toEqual([expect.objectContaining({ file: 'test/main.test.lua', name: 'reaches bindings, exports, npm and D1', ok: true })]);

			fs.rmSync(path.join(dir, '.dev.vars'));
			fs.rmSync(path.join(dir, '.dev.vars.staging'));
			fs.writeFileSync(path.join(dir, '.env'), 'SECRET=base');
			fs.writeFileSync(path.join(dir, '.env.staging.local'), 'SECRET="top=secret" # local override');
			const rerun = await runTests({ root: dir, mode: 'staging', filter: 'exports' });
			expect(rerun.results).toEqual(results);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('errors clearly when cloudflare.config.ts has no worker section', async () => {
		const dir = path.join(root, '.cache', 'cf-no-worker');
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'cloudflare.config.ts'), 'import { defineConfig } from "cf/config";\nexport default defineConfig({});\n');
		fs.writeFileSync(path.join(dir, 'src', 'main.lua'), 'return {}');
		fs.writeFileSync(path.join(dir, 'test', 'main.test.lua'), 'local t = require("worker.test")\nt.it("x", function() end)');
		try {
			await expect(runTests({ root: dir })).rejects.toThrow('cloudflare.config.ts has no worker configuration');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('supports --cf and --mode flags through the CLI', () => {
		const dir = path.join(root, '.cache', 'cf-cli-test');
		fs.rmSync(dir, { recursive: true, force: true });
		const cli = path.join(root, 'dist', 'cli.js');
		try {
			const initOut = spawnSync(process.execPath, [cli, 'init', dir, '--cf'], { encoding: 'utf8' });
			expect(initOut.status, initOut.stderr).toBe(0);
			expect(fs.existsSync(path.join(dir, 'cloudflare.config.ts'))).toBe(true);
			fs.writeFileSync(path.join(dir, 'cloudflare.config.ts'), [
				'import { bindings, defineConfig } from "cf/config";',
				'export default defineConfig(({ mode }) => ({',
				'\tworker: { name: "cli-cf", compatibilityDate: "2026-12-01", entrypoint: "./build/worker.js", env: { ENV_MODE: bindings.text(mode ?? "dev") } },',
				'}));',
			].join('\n'));
			const typesOut = spawnSync(process.execPath, [cli, 'types', '--root', dir, '--mode', 'staging'], { encoding: 'utf8' });
			expect(typesOut.status, typesOut.stderr).toBe(0);
			expect(fs.readFileSync(path.join(dir, 'build', 'types', 'env.lua'), 'utf8')).toContain('---@field ENV_MODE "staging"');
			const buildOut = spawnSync(process.execPath, [cli, 'build', '--root', dir, '--mode', 'prod', '--no-aot', '--no-snapshot'], { encoding: 'utf8' });
			expect(buildOut.status, buildOut.stderr).toBe(0);
			expect(fs.readFileSync(path.join(dir, 'build', 'types', 'env.lua'), 'utf8')).toContain('---@field ENV_MODE "prod"');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('applies the D1 migrations before the tests', async () => {
		const { results } = await runTests({ root: path.join(root, 'examples', 'd1') });
		expect(results.length).toBeGreaterThan(0);
		expect(results.filter(result => !result.ok)).toEqual([]);
	});

	it('leaves the tests and worker.test out of the production build', async () => {
		const { modules } = await build({ root: fixture, aot: false, snapshot: false });
		expect(modules).toContain('greet');
		expect(modules).not.toContain('greet.test');
		expect(modules).not.toContain('worker.test');
	});
});

// Removes the link to this repository without following it: a junction on Windows is a directory, elsewhere a symlink is a file
function removeLink(link: string): void {
	if (process.platform === 'win32') {
		fs.rmdirSync(link);
	} else {
		fs.unlinkSync(link);
	}
}

// Runs npm test in a copy of an example under .cache, with workers-lua linked into its node_modules as npm install would
// put it, so it runs as in a project of its own. Its other dependencies resolve from this repository's node_modules,
// but for the packages named, which are linked too. Returns the output, having checked that the tests passed.
function npmTest(name: string, packages: string[] = []): string {
	const dir = path.join(root, '.cache', 'example-tests', name);
	const links = new Map([['workers-lua', root], ...packages.map(dependency => [dependency, path.join(root, 'node_modules', dependency)] as const)]);
	function unlink(): void {
		for (const dependency of links.keys()) {
			const link = path.join(dir, 'node_modules', dependency);
			if (fs.existsSync(link)) {
				removeLink(link);
			}
		}
	}
	// links an earlier run left are removed before the directory, so its removal can't follow one into this repository
	unlink();
	fs.rmSync(dir, { recursive: true, force: true });
	const source = path.join(root, 'examples', name);
	fs.cpSync(source, dir, { recursive: true, filter: file => !/[/\\](?:build|node_modules|\.wrangler|\.cloudflare)$/.test(file) });
	fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
	for (const [dependency, target] of links) {
		fs.symlinkSync(target, path.join(dir, 'node_modules', dependency), 'junction');
	}
	const cli = path.join(root, 'dist', 'cli.js');
	fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'workers-lua'), `#!/bin/sh\nexec node "${cli.replaceAll('\\', '/')}" "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'workers-lua.cmd'), `@node "${cli}" %*\r\n`);
	try {
		const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', DO_NOT_TRACK: '1' };
		const result = spawnSync('npm test', { cwd: dir, shell: true, encoding: 'utf8', env });
		// without colours, which CI turns on
		const output = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
		expect(result.status, output).toBe(0);
		expect(output).toMatch(/Tests\s+\d+ passed/);
		return output;
	} finally {
		unlink();
	}
}

describe('the examples\' own tests', () => {
	// kv tests with @cloudflare/vitest-plugin, router with wrangler's test server; both have Lua tests too
	it.each(['kv', 'router'])('%s passes npm test', (name) => {
		expect(npmTest(name)).toMatch(/\d+ passed, 0 failed/);
	}, 180000);

	// cf builds with the project's own wrangler, and stops when it isn't installed there
	it('test-server passes npm test, running what cf builds with @cloudflare/test-server', () => {
		expect(npmTest('test-server', ['wrangler'])).toContain('Delegating to Wrangler');
	}, 180000);
});
