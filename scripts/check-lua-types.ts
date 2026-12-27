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

const VERSION = '3.19.4';
const ASSETS: Record<string, { name: string; sha256: string; }> = {
	'linux-x64': { name: `lua-language-server-${VERSION}-linux-x64.tar.gz`, sha256: 'a43117ea088ff99c5b312e57c2d491d5fe4d31c9014550778d95aee1e356a558' },
	'linux-arm64': { name: `lua-language-server-${VERSION}-linux-arm64.tar.gz`, sha256: 'daf2d6378fb77f33276918503e2bef365c68f5b53961e0a6a66ae22657340e6d' },
	'darwin-x64': { name: `lua-language-server-${VERSION}-darwin-x64.tar.gz`, sha256: '3072a274b6b912a3b5c683d908f54d25be24b09df89a2f4eef39376766087bd4' },
	'darwin-arm64': { name: `lua-language-server-${VERSION}-darwin-arm64.tar.gz`, sha256: '989887857042ee424e0685f2c75cf0081e4e939a56ffcbac4b4a393988066993' },
	'win32-x64': { name: `lua-language-server-${VERSION}-win32-x64.zip`, sha256: '2e4c5e5bf7c0efc88af194c16e5defe2bda684ed9c26bdcdfeb8408ca889e95c' },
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
