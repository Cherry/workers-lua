// Random programs do the same interpreted, compiled ahead of time and with the collector always running as they do in Lua
// as it's released. A failure names its seed: node --run fuzz -- --seed <seed> --seconds 0 runs it again.
import { expect, it } from 'vitest';

import {
	FUZZ_TIMEOUT,
	bytecode,
	compile,
	difference,
	log,
	referenceLog,
	seeds,
} from './harness.js';
import { libraryProgram } from './library.js';
import { luaProgram } from './program.js';

const encoder = new TextEncoder();

it('runs random programs as Lua does', () => {
	for (const seed of seeds(12)) {
		const source = luaProgram(seed);
		const chunk = bytecode(encoder.encode(source), '@main.lua');
		const expected = referenceLog(source);
		const compiled = compile(chunk, 'main');
		expect(difference(expected, log(chunk)), `seed ${seed}, interpreted`).toBeUndefined();
		expect(difference(expected, log(chunk, { compiled })), `seed ${seed}, compiled`).toBeUndefined();
		if (seed % 4 === 0) {
			expect(difference(expected, log(chunk, { compiled, stressed: true })), `seed ${seed}, compiled, collecting garbage`).toBeUndefined();
		}
	}
}, FUZZ_TIMEOUT);

it('answers random standard library calls as Lua does', () => {
	for (const seed of seeds(6)) {
		const source = libraryProgram(seed);
		expect(difference(referenceLog(source), log(bytecode(encoder.encode(source), '@main.lua'))), `seed ${seed}`).toBeUndefined();
	}
}, FUZZ_TIMEOUT);
