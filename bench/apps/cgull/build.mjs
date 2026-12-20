// Runs cgull's own build; its exports map hides lib/build.js, so it's imported by path.
import fs from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
const { build } = await import('./node_modules/create-cgull/lib/build.js');

let pending;
if (process.platform === 'win32') {
	// cgull only knows Linux/macOS wasi-sdk builds and probes for bin/clang without .exe.
	process.env.WASI_SDK_PATH ??= path.resolve(root, '../../../.cache/wasi-sdk-35/wasi-sdk-35.0-x86_64-windows');
	const existsSync = fs.existsSync;
	fs.existsSync = file => existsSync(file) || (String(file).endsWith(`${path.sep}clang`) && existsSync(`${file}.exe`));
	// The SDK lookup runs synchronously inside build(), before its first await, so the spoof ends before clang is spawned.
	const platform = Object.getOwnPropertyDescriptor(process, 'platform');
	Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
	try {
		pending = build({ root });
	} finally {
		Object.defineProperty(process, 'platform', platform);
	}
} else {
	pending = build({ root });
}
const built = await pending;
console.error(`cgull: built ${path.relative(root, built)}`);
