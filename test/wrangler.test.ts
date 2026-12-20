// Bundles a project with wrangler as a user's would be, with workers-lua resolved through its package exports.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, expect, it } from 'vitest';

import { build } from '../src/build.js';

const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-wrangler-'));

afterAll(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

it('bundles the generated Worker, its snapshot, lua.wasm and kernels.wasm with wrangler', async () => {
	fs.cpSync(path.join(root, 'examples', 'hello', 'src'), path.join(dir, 'src'), { recursive: true });
	// a function the build compiles ahead of time
	fs.writeFileSync(path.join(dir, 'src', 'square.lua'), 'local function square(n)\n\treturn n * n\nend\nreturn square\n');
	// the build ran above, so the config needs no build command
	fs.writeFileSync(path.join(dir, 'wrangler.json'), JSON.stringify({
		name: 'bundle-test',
		main: 'build/worker.js',
		compatibility_date: '2026-12-01',
		durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
		migrations: [{ tag: 'v1', new_sqlite_classes: ['Counter'] }],
	}));
	fs.mkdirSync(path.join(dir, 'node_modules'));
	fs.symlinkSync(root, path.join(dir, 'node_modules', 'workers-lua'), 'junction');
	const built = await build({ root: dir });
	expect(built.kernels).toEqual([{ module: 'square', line: 1, name: 'square' }]);

	const result = spawnSync(process.execPath, [path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'deploy', '--dry-run', '--outdir', 'out'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
	});
	expect(result.status, result.stderr).toBe(0);
	const files = fs.readdirSync(path.join(dir, 'out'));
	expect(files).toContain('worker.js');
	expect(files.some(file => /lua(?:-core)?\.wasm$/.test(file))).toBe(true);
	expect(files.some(file => file.endsWith('snapshot.bin'))).toBe(true);
	expect(files.some(file => file.endsWith('kernels.wasm'))).toBe(true);
});
