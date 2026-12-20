// Lints the C sources in csrc/: formatting by clang-format (applied with --fix), warnings stricter than the build's,
// and the clang-tidy checks in .clang-tidy, all from the wasi-sdk that build:wasm downloads.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const cacheDir = path.join(root, '.cache');
const fix = process.argv.includes('--fix');

// The build compiles Lua's sources too, so it keeps to -Wall; sign-compare is off for musl's c - '0' < 10U range checks
const WARNINGS = ['-Wall', '-Wextra', '-Wno-sign-compare', '-Wpedantic', '-Wshadow', '-Wstrict-prototypes', '-Wimplicit-fallthrough', '-Wundef', '-Wformat=2'];

// WASI_SDK_PATH, or the wasi-sdk build:wasm extracted into .cache
function sdkDir(): string | undefined {
	if (process.env.WASI_SDK_PATH) {
		return process.env.WASI_SDK_PATH;
	}
	const dir = path.join(cacheDir, 'wasi-sdk-35');
	const extracted = fs.existsSync(dir) ? fs.readdirSync(dir).find(name => name.startsWith('wasi-sdk-')) : undefined;
	return extracted && path.join(dir, extracted);
}

function sources(dir: string, out: string[] = []): string[] {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			sources(full, out);
		} else if (/\.[ch]$/.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

// A tool's output when it fails, or '' when it passes
async function problems(tool: string, args: string[]): Promise<string> {
	try {
		await run(tool, args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
		return '';
	} catch (error) {
		const { code, stdout = '', stderr = '' } = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; };
		if (code === 'ENOENT') {
			throw new Error(`${tool} is missing`, { cause: error });
		}
		return `${stdout}${stderr}`.trim();
	}
}

async function main(): Promise<void> {
	const sdk = sdkDir();
	const luaDir = path.join(cacheDir, 'lua-patched');
	if (!sdk || !fs.existsSync(luaDir)) {
		console.log('lint-c: skipped, as the C tools and Lua headers come with the wasi-sdk: run node --run build:wasm first');
		return;
	}
	const tool = (name: string) => path.join(sdk, 'bin', process.platform === 'win32' ? `${name}.exe` : name);
	const files = sources(path.join(root, 'csrc'));
	const units = files.filter(file => file.endsWith('.c'));
	// as build-wasm.ts compiles them, less its code generation flags
	const flags = [
		'--target=wasm32-wasip1',
		`--sysroot=${path.join(sdk, 'share', 'wasi-sysroot')}`,
		'-std=c17',
		`-I${luaDir}`,
		'-include',
		path.join(root, 'csrc', 'wasi_config.h'),
		'-D_WASI_EMULATED_PROCESS_CLOCKS',
		'-DWL_BUILD_ID=0',
	];

	const format = fix ? ['-i', ...files] : ['--dry-run', '-Werror', ...files];
	const results = await Promise.all([
		problems(tool('clang-format'), ['--style=file', ...format]),
		...units.map(file => problems(tool('clang'), [...flags, ...WARNINGS, '-Werror', '-fsyntax-only', file])),
		...units.map(file => problems(tool('clang-tidy'), ['--quiet', file, '--', ...flags])),
	]);
	const failed = results.filter(Boolean);
	for (const output of failed) {
		console.log(output);
	}
	if (failed.length > 0) {
		console.log(`\nlint-c: ${failed.length} check${failed.length === 1 ? '' : 's'} failed`);
		process.exitCode = 1;
	}
}

await main();
