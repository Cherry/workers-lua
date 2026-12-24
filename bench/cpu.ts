// Times CPU-bound Lua (bench/programs) in Node, interpreted and compiled ahead of time, and checks that both give the
// same results. Usage: node bench/cpu.ts [--save name] [--compare name] [program...]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { build } from '../dist/index.js';
import { LuaVM } from '../dist/runtime/index.js';

type Program = () => unknown;
type Times = Record<string, { interpreted: number; compiled: number; control?: number; }>;

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: { save: { type: 'string' }, compare: { type: 'string' } },
});
const ROUNDS = 12;
// A sample repeats a program until it has run this long, so timer steps and pauses don't decide it
const SAMPLE_MS = 40;
const root = path.join(import.meta.dirname, 'programs');
const saved = (name: string) => path.join(import.meta.dirname, 'out-cpu', `${name}.json`);

async function load(aot: boolean): Promise<Record<string, Program>> {
	const result = await build({ root, snapshot: false, aot });
	const read = (file: string) => new WebAssembly.Module(fs.readFileSync(file));
	const vm = new LuaVM(read(result.wasmFile), { kernels: result.kernelsFile ? read(result.kernelsFile) : undefined });
	const index = JSON.parse(/const index = (\{[^}]*\});/.exec(fs.readFileSync(result.outFile, 'utf8'))?.[1] ?? '{}') as Record<string, [number, number]>;
	const data = fs.readFileSync(result.dataFile);
	for (const [name, [offset, length]] of Object.entries(index)) {
		vm.preload(name, data.subarray(offset, offset + length));
	}
	return vm.global('require')?.('main') as Record<string, Program>;
}

function sample(program: Program): number {
	const start = performance.now();
	let runs = 0;
	let elapsed = 0;
	while (elapsed < SAMPLE_MS) {
		program();
		runs++;
		elapsed = performance.now() - start;
	}
	return elapsed / runs;
}

// Work that never changes, to tell a slower machine from slower Lua when comparing runs
function control(): unknown {
	const slots = new Uint32Array(4096);
	let hash = 1;
	for (let i = 0; i < 400000; i++) {
		hash = Math.imul(hash ^ i, 0x01_00_01_93) >>> 0;
		const slot = hash & 4095;
		slots[slot] = (slots[slot] ?? 0) + hash;
	}
	return slots[0];
}

function geometricMean(ratios: number[]): string {
	return Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length).toFixed(2);
}

const interpreted = await load(false);
const compiled = await load(true);
const names = Object.keys(interpreted).filter(name => positionals.length === 0 || positionals.includes(name)).toSorted((left, right) => left.localeCompare(right));
const times: Times = {};
for (const name of names) {
	const [left, right] = [interpreted[name], compiled[name]];
	if (!left || !right) {
		throw new Error(`no program ${name}`);
	}
	const [expected, actual] = [left(), right()];
	if (expected !== actual) {
		throw new Error(`${name}: compiled gave ${String(actual)}, interpreted ${String(expected)}`);
	}
	const best = { interpreted: Infinity, compiled: Infinity, control: Infinity };
	for (let round = 0; round < ROUNDS; round++) {
		best.interpreted = Math.min(best.interpreted, sample(left));
		best.compiled = Math.min(best.compiled, sample(right));
		best.control = Math.min(best.control, sample(control));
	}
	times[name] = best;
}

const before = options.compare ? JSON.parse(fs.readFileSync(saved(options.compare), 'utf8')) as Times : {};
const gains = { interpreted: [] as number[], compiled: [] as number[], both: [] as number[] };
console.log(`${'program'.padEnd(12)}interpreted    compiled   ratio${options.compare ? `   vs ${options.compare}: interpreted  compiled` : ''}`);
for (const [name, time] of Object.entries(times)) {
	const ratio = time.interpreted / time.compiled;
	gains.both.push(ratio);
	let line = `${name.padEnd(12)}${time.interpreted.toFixed(2).padStart(8)} ms ${time.compiled.toFixed(2).padStart(8)} ms ${ratio.toFixed(2).padStart(6)}x`;
	const old = before[name];
	if (old) {
		const machine = old.control && time.control ? time.control / old.control : 1;
		const [interpretedGain, compiledGain] = [machine * old.interpreted / time.interpreted, machine * old.compiled / time.compiled];
		gains.interpreted.push(interpretedGain);
		gains.compiled.push(compiledGain);
		line += `${interpretedGain.toFixed(2).padStart(20)}x ${compiledGain.toFixed(2).padStart(8)}x`;
	}
	console.log(line);
}
console.log(`geometric mean: compiled is ${geometricMean(gains.both)}x interpreted`);
if (options.compare) {
	console.log(`against ${options.compare}: interpreted ${geometricMean(gains.interpreted)}x, compiled ${geometricMean(gains.compiled)}x as fast`);
}
if (options.save) {
	fs.mkdirSync(path.dirname(saved(options.save)), { recursive: true });
	fs.writeFileSync(saved(options.save), `${JSON.stringify(times, null, '\t')}\n`);
}
