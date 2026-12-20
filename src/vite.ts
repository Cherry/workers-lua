// A Vite plugin for building and watching a Lua Worker with Vite (including @cloudflare/vite-plugin for cf dev/build)
// and Vitest (@cloudflare/vitest-plugin).
import path from 'node:path';

import { build } from './build.js';
import { findConfig } from './config.js';

import type { BuildOptions, BuildResult } from './build.js';

/** Minimal Vite dev server surface used here, so workers-lua needs no vite types. */
export interface ViteWatcher {
	add(paths: string | readonly string[]): unknown;
	on(event: 'add' | 'change' | 'unlink', listener: (file: string) => void): unknown;
}

export interface ViteDevServer {
	watcher: ViteWatcher;
}

/** The parts of vitest's plugin context luaWorker uses, so workers-lua needs no vitest types. */
export interface LuaWorkerContext {
	vitest: {
		config: { watch: boolean; };
		vite: { watcher: ViteWatcher; };
		invalidateFile(file: string): void;
		globTestSpecifications(): Promise<unknown[]>;
		rerunTestSpecifications(specifications: never[], allTestsRun?: boolean): Promise<unknown>;
	};
}

export interface LuaWorkerPlugin {
	name: string;
	configResolved(config: { root: string; }): Promise<void>;
	configureServer(server: ViteDevServer): void;
	configureVitest(context: LuaWorkerContext): void;
}

function isSourceOrConfig(file: string, src: string, configFile?: string): boolean {
	const resolved = path.resolve(file);
	if (configFile && resolved === path.resolve(configFile)) {
		return true;
	}
	if (!resolved.endsWith('.lua') || resolved.endsWith('.test.lua')) {
		return false;
	}
	return !path.relative(src, resolved).startsWith('..');
}

/**
 * Builds the Worker when Vite or Vitest starts and rebuilds it when a Lua source or the config file changes. Takes
 * the options of workers-lua build, with root relative to Vite's root.
 */
export function luaWorker(options: BuildOptions = {}): LuaWorkerPlugin {
	let root = path.resolve(options.root ?? '.');
	let queue = Promise.resolve();

	function enqueueRebuild(onBuilt?: (built: BuildResult) => void): void {
		queue = queue.then(async () => {
			try {
				const built = await build({ ...options, root });
				onBuilt?.(built);
			} catch (error) {
				console.error(`workers-lua: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	}

	function watchSources(watcher: ViteWatcher, onBuilt?: (built: BuildResult) => void): void {
		const src = path.resolve(root, options.src ?? 'src');
		const configFile = findConfig(root, options.config);
		watcher.add(configFile ? [src, configFile] : src);
		const onEvent = (file: string) => {
			if (!isSourceOrConfig(file, src, configFile)) {
				return;
			}
			enqueueRebuild(onBuilt);
		};
		watcher.on('change', onEvent);
		watcher.on('add', onEvent);
		watcher.on('unlink', onEvent);
	}

	return {
		name: 'workers-lua',
		async configResolved(config) {
			root = path.resolve(config.root, options.root ?? '.');
			await build({ ...options, root });
		},
		configureServer(server) {
			watchSources(server.watcher);
		},
		configureVitest({ vitest }) {
			if (!vitest.config.watch) {
				return;
			}
			watchSources(vitest.vite.watcher, (built) => {
				// the tests don't import worker.js, so its change alone wouldn't rerun them
				for (const output of [built.outFile, built.dataFile, built.kernelsFile, built.packagesFile]) {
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
