// Random values survive crossing between JavaScript and Lua, whatever runs as they do. A failure names its seed:
// node --run fuzz -- --seed <seed> --seconds 0 runs it again.
import { expect, it } from 'vitest';

import { BRIDGE_LUA, BridgeFuzzer } from './bridge.js';
import { FUZZ_TIMEOUT, newVM, seeds } from './harness.js';

it('passes random values between JavaScript and Lua', async () => {
	for (const seed of seeds(30)) {
		const vm = newVM();
		vm.preload('bridge', BRIDGE_LUA);
		// every other one with the collector always running
		const fuzzer = new BridgeFuzzer(vm, seed, seed % 2 === 0);
		expect(await fuzzer.run(40), `seed ${seed}`).toEqual([]);
		expect(vm.broken, `seed ${seed}`).toBe(false);
	}
}, FUZZ_TIMEOUT);
