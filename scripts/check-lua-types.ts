// Type checks Lua with LuaLS (lua-language-server): the definitions in types/ themselves, and each example against
// them and its generated env types, as a user's editor would. Needs dist/ (node --run build). LuaLS is downloaded
// once into .cache (or $WORKERS_LUA_CACHE) and checked against pinned SHA-256 digests.
// Usage: node scripts/check-lua-types.ts [dir...]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const cacheDir = process.env.WORKERS_LUA_CACHE ?? path.join(root, '.cache');

const VERSION = '3.19.2';
const ASSETS: Record<string, { name: string; sha256: string; }> = {
	'linux-x64': { name: `lua-language-server-${VERSION}-linux-x64.tar.gz`, sha256: '93ad326b10f6c00911dd8c450fa098332dbd8f9f45d1052f5636a2d54479b947' },
	'linux-arm64': { name: `lua-language-server-${VERSION}-linux-arm64.tar.gz`, sha256: '17b8e401a874440adeb649e5024c364f2bb9d15156c74a40e56d1ae9a1b2e4f2' },
	'darwin-x64': { name: `lua-language-server-${VERSION}-darwin-x64.tar.gz`, sha256: '6f2174ece5ec63bcd9d5b22b2c902445c1cd9045fafe48c62602448ebf4c09cc' },
	'darwin-arm64': { name: `lua-language-server-${VERSION}-darwin-arm64.tar.gz`, sha256: '79149584320a23bd5fcd5bc31f47a1975acd8a4560a0e89036bb1016fa61687f' },
	'win32-x64': { name: `lua-language-server-${VERSION}-win32-x64.zip`, sha256: '4a3dc851b3b31e7b75a23f645d1ba4a2137579a55f5fa4edbb17a3e2a6254044' },
};

// Downloads and extracts LuaLS into .cache once: the directory only exists after a complete extraction
async function luals(): Promise<string> {
	const dir = path.join(cacheDir, `lua-language-server-${VERSION}`);
	const binary = path.join(dir, 'bin', process.platform === 'win32' ? 'lua-language-server.exe' : 'lua-language-server');
	if (fs.existsSync(dir)) {
		return binary;
	}
	const asset = ASSETS[`${process.platform}-${process.arch}`];
	if (!asset) {
		throw new Error(`No pinned lua-language-server for ${process.platform}-${process.arch}`);
	}
	const url = `https://github.com/LuaLS/lua-language-server/releases/download/${VERSION}/${asset.name}`;
	console.log(`Downloading ${url}`);
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Downloading ${url} failed: ${response.status} ${response.statusText}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	const digest = createHash('sha256').update(bytes).digest('hex');
	if (digest !== asset.sha256) {
		throw new Error(`Checksum mismatch for ${url}: expected ${asset.sha256}, got ${digest}`);
	}
	const staging = `${dir}.partial`;
	fs.rmSync(staging, { recursive: true, force: true });
	fs.mkdirSync(staging, { recursive: true });
	fs.writeFileSync(path.join(staging, asset.name), bytes);
	// Windows' own tar is bsdtar, which reads the zip, where a GNU tar first on the PATH (as Git Bash puts it) can't
	const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'tar.exe') : 'tar';
	const result = spawnSync(tar, ['-xf', asset.name], { cwd: staging, stdio: 'inherit' });
	if (result.status !== 0) {
		throw new Error(`Extracting ${url} failed`);
	}
	fs.rmSync(path.join(staging, asset.name));
	fs.renameSync(staging, dir);
	return binary;
}

interface Diagnostic {
	code: string;
	message: string;
	range: { start: { line: number; character: number; }; };
	severity: number;
}

// The diagnostics LuaLS finds in a directory, by file
function check(binary: string, dir: string): Map<string, Diagnostic[]> {
	const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-luals-'));
	try {
		const result = spawnSync(binary, ['--check', dir, '--checklevel=Information', '--check_format=json', `--logpath=${logs}`], { encoding: 'utf8' });
		if (result.error) {
			throw result.error;
		}
		const report = path.join(logs, 'check.json');
		const found = new Map<string, Diagnostic[]>();
		if (!fs.existsSync(report)) {
			return found;
		}
		const byUri = JSON.parse(fs.readFileSync(report, 'utf8')) as Record<string, Diagnostic[]>;
		for (const [uri, diagnostics] of Object.entries(byUri)) {
			found.set(path.relative(root, decodeURIComponent(new URL(uri).pathname).replace(/^\/(\w:)/, '$1')), diagnostics);
		}
		return found;
	} finally {
		fs.rmSync(logs, { recursive: true, force: true });
	}
}

const binary = await luals();
const projects = [
	...fs.readdirSync(path.join(root, 'examples')).map(name => path.join(root, 'examples', name)),
	path.join(root, 'site'),
];
for (const project of projects) {
	const result = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'types', '--root', project], { stdio: 'ignore' });
	if (result.status !== 0) {
		throw new Error(`Writing the env types of ${path.relative(root, project)} failed: build dist with node --run build`);
	}
}
const dirs = process.argv.length > 2 ? process.argv.slice(2).map(dir => path.resolve(dir)) : [path.join(root, 'types'), ...projects];
let problems = 0;
for (const dir of dirs) {
	for (const [file, diagnostics] of check(binary, dir)) {
		for (const { code, message, range } of diagnostics) {
			problems++;
			console.log(`${file}:${range.start.line + 1}:${range.start.character + 1}: ${message.split('\n', 1)[0]} (${code})`);
		}
	}
}
if (problems > 0) {
	console.log(`\n${problems} Lua type problem${problems === 1 ? '' : 's'}`);
	process.exitCode = 1;
} else {
	console.log(`Lua types check in ${dirs.length} director${dirs.length === 1 ? 'y' : 'ies'}`);
}
