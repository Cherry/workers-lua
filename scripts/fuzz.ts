// Runs the fuzz tests (test/fuzz) for longer than the test suite does, from a random seed or a given one:
//
//   node --run fuzz                               a minute of each
//   node --run fuzz -- --seconds 600              ten
//   node --run fuzz -- --seed 1234 --seconds 0    the one seed a failure named
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: {
		seconds: { type: 'string', default: '60' },
		seed: { type: 'string', default: String(crypto.randomInt(1_000_000_000)) },
	},
});

const root = path.resolve(import.meta.dirname, '..');
console.log(`Fuzzing for ${values.seconds} seconds from seed ${values.seed}`);
const { status } = spawnSync(process.execPath, [path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'test/fuzz'], {
	cwd: root,
	env: { ...process.env, FUZZ_SEED: values.seed, FUZZ_SECONDS: values.seconds },
	stdio: 'inherit',
});
process.exitCode = status ?? 1;
