// Installs the packed npm package into a new project and runs init, test and a dry-run deploy, as a user would, to
// catch a file the package leaves out. Needs wasm/ and dist/ built (node --run build:wasm && node --run build).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const project = path.join(root, '.cache', 'package-test');

function run(command: string, cwd = project): string {
	console.log(`$ ${command}`);
	const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8' });
	const output = `${result.stdout}${result.stderr}`;
	if (result.status !== 0) {
		console.error(output);
		throw new Error(`${command} exited with ${result.status}`);
	}
	return output;
}

fs.rmSync(project, { recursive: true, force: true });
fs.mkdirSync(project, { recursive: true });
fs.copyFileSync(path.join(root, '.npmrc'), path.join(project, '.npmrc'));
fs.writeFileSync(path.join(project, 'package.json'), `${JSON.stringify({ name: 'package-test', private: true, type: 'module' }, null, '\t')}\n`);

const { name, version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; };
run(`npm pack --ignore-scripts --pack-destination "${project}"`, root);
// the wrangler this repository tests with, so the result doesn't depend on the latest release
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version: string; }>; };
const wrangler = lock.packages['node_modules/wrangler']?.version ?? 'latest';
run(`npm install --save-dev ./${name}-${version}.tgz wrangler@${wrangler}`);

run('npx workers-lua init');
const tests = run('npx workers-lua test');
if (!/\d+ passed, 0 failed/.test(tests)) {
	throw new Error(`workers-lua test didn't pass:\n${tests}`);
}
run('npx wrangler deploy --dry-run --outdir dist');
console.log('The packed package installs, scaffolds, tests and bundles');
