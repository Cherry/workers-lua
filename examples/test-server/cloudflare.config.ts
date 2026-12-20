import {
	bindings,
	defineConfig,
	exports,
	triggers,
} from 'cf/config';

export default defineConfig({
	worker: {
		name: 'test-server-lua',
		compatibilityDate: '2026-12-01',
		// what workers-lua build writes: cf has no build command of its own to run, so the scripts in package.json run both
		entrypoint: './build/worker.js',
		env: {
			GREETING: bindings.text('Hello from Lua'),
		},
		exports: {
			Counter: exports.durableObject({ storage: 'sqlite' }),
		},
		triggers: [
			triggers.scheduled({ schedule: '0 * * * *' }),
		],
	},
});
