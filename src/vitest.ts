// A Vite plugin for testing a Lua Worker with vitest and @cloudflare/vitest-plugin, which runs the worker.js this builds.
import path from 'node:path';

import { build } from './build.js';

import type { BuildOptions, BuildResult } from './build.js';

/** The parts of vitest's plugin context luaWorker uses, so workers-lua needs no vitest types. */
export interface LuaWorkerContext {
	vitest: {
		config: { watch: boolean; };
		vite: { watcher: { add(paths: string): unknown; on(event: 'change', listener: (file: string) => void): unknown; }; };
		invalidateFile(file: string): void;
		globTestSpecifications(): Promise<unknown[]>;
		rerunTestSpecifications(specifications: never[], allTestsRun?: boolean): Promise<unknown>;
	};
}

export interface LuaWorkerPlugin {
	name: string;
	configResolved(config: { root: string; }): void;
	configureVitest(context: LuaWorkerContext): void;
}

/**
 * Builds the Worker when vitest starts and, in watch mode, again when a Lua source changes, then reruns the tests. Takes
 * the options of workers-lua build, with root relative to vitest's root.
 */
export function luaWorker(options: BuildOptions = {}): LuaWorkerPlugin {
	let root = path.resolve(options.root ?? '.');
	let result: BuildResult | undefined;
	return {
		name: 'workers-lua',
		configResolved(config) {
			root = path.resolve(config.root, options.root ?? '.');
			result = build({ ...options, root });
		},
		configureVitest({ vitest }) {
			if (!vitest.config.watch) {
				return;
			}
			const src = path.resolve(root, options.src ?? 'src');
			vitest.vite.watcher.add(src);
			vitest.vite.watcher.on('change', (file) => {
				if (!file.endsWith('.lua') || file.endsWith('.test.lua') || path.relative(src, file).startsWith('..')) {
					return;
				}
				try {
					result = build({ ...options, root });
				} catch (error) {
					console.error(`workers-lua: ${error instanceof Error ? error.message : String(error)}`);
					return;
				}
				// the tests don't import worker.js, so its change alone wouldn't rerun them
				for (const output of [result.outFile, result.dataFile, result.kernelsFile, result.packagesFile]) {
					if (output) {
						vitest.invalidateFile(output);
					}
				}
				vitest.globTestSpecifications()
					.then(specifications => vitest.rerunTestSpecifications(specifications as never[], true))
					.catch((error: unknown) => console.error(error));
			});
		},
	};
}
