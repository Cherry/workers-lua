// Lua's own test suite (https://www.lua.org/tests), interpreted and compiled ahead of time.
import fs from 'node:fs';
import path from 'node:path';

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import {
	bytecode,
	compile,
	newVM,
	referenceFile,
} from './fuzz/harness.js';

import type { Compiled } from './fuzz/harness.js';

// Left out: all.lua runs the rest, main.lua and files.lua test the lua command and files, big.lua, heavy.lua and
// verybig.lua do nothing or need gigabytes when run as these are, and memerr.lua needs a debug build of Lua
const FILES = [
	'api',
	'attrib',
	'bitwise',
	'calls',
	'closure',
	'code',
	'constructs',
	'coroutine',
	'cstack',
	'db',
	'errors',
	'events',
	'gc',
	'gengc',
	'goto',
	'literals',
	'locals',
	'math',
	'nextvar',
	'pm',
	'sort',
	'strings',
	'tpack',
	'utf8',
	'vararg',
];

// What each file expects that differs here by design, and what it's replaced with
const DIFFERENCES: Record<string, { why: string; from: string; to: string; }[]> = {
	errors: [{
		why: 'calls from the host run on a coroutine, so there is never code outside one to yield from',
		from: 'checkmessage("coroutine.yield()", "outside a coroutine")',
		to: '',
	}],
	literals: [{
		why: 'os.setlocale takes any name, as wasi-libc does, and changes nothing',
		from: 'if os.setlocale("pt_BR") or os.setlocale("ptb") then',
		to: 'if false then',
	}],
};

// The settings all.lua makes for a portable run, with less of the slow tests
const PRELUDE = '_port = true _soft = true _nomsg = true arg = {} Message = print return true';

function source(name: string): Uint8Array {
	const file = path.join(referenceFile('lua-tests'), 'lua-5.5.1-tests', `${name}.lua`);
	// some files hold bytes that aren't UTF-8
	let text = fs.readFileSync(file, 'latin1');
	for (const { from, to } of DIFFERENCES[name] ?? []) {
		expect(text.split(from), `${name}.lua has ${from} once`).toHaveLength(2);
		text = text.replace(from, () => to);
	}
	return Buffer.from(text, 'latin1');
}

async function run(name: string, chunk: Uint8Array, compiled?: Compiled): Promise<void> {
	const vm = newVM(compiled?.runtime, compiled?.kernels);
	vm.preload('prelude', PRELUDE);
	for (const helper of ['bwcoercion', 'tracegc']) {
		vm.preload(helper, bytecode(source(helper), `@${helper}.lua`));
	}
	vm.preload(name, chunk);
	const require = vm.global('require') as (name: string) => unknown;
	require('prelude');
	await require(name);
}

describe('Lua\'s test suite', () => {
	beforeEach(() => {
		// the files print what they are testing
		vi.spyOn(console, 'log').mockReturnValue();
		vi.spyOn(console, 'error').mockReturnValue();
		vi.spyOn(console, 'warn').mockReturnValue();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(FILES)('passes %s.lua interpreted', async (name) => {
		await run(name, bytecode(source(name), `@${name}.lua`));
	});

	it.each(FILES)('passes %s.lua compiled', async (name) => {
		const chunk = bytecode(source(name), `@${name}.lua`);
		await run(name, chunk, compile(chunk, name));
	});
});
