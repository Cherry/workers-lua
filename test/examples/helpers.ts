// Builds a Worker from its folder and runs it in workerd (through Miniflare) with the bindings its wrangler config declares,
// so each example's config lives in one place.
import path from 'node:path';

import { build as bundle } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions, unstable_readConfig } from 'wrangler';

import { build } from '../../src/build.js';
import { bundlePackages } from '../../src/packages.js';

type V4Options = Parameters<typeof convertV4MiniflareOptions>[0];
export type WorkerOptions = Extract<V4Options, { workers: unknown; }>['workers'][number];
export type SharedOptions = Omit<V4Options, 'workers' | keyof WorkerOptions>;

const root = path.resolve(import.meta.dirname, '..', '..');

export function exampleDir(name: string): string {
	return path.join(root, 'examples', name);
}

// A TypeScript entry that imports the Lua Worker, with its npm packages bundled in, as wrangler would
async function bundleEntry(entry: string): Promise<string> {
	const result = await bundle({ entryPoints: [entry], bundle: true, write: false, format: 'esm', external: ['../build/worker.js'] });
	return result.outputFiles[0]?.text ?? '';
}

/** The Miniflare options of the Worker in dir: its build output, with the bindings of its wrangler.jsonc. */
export async function workerIn(dir: string, overrides: Partial<WorkerOptions> = {}): Promise<WorkerOptions> {
	const outDir = path.join(dir, 'build');
	// relative imports, since Miniflare loads modules from disk without resolving packages
	const relative = (file: string) => path.relative(outDir, path.join(root, file)).split(path.sep).join('/');
	const { outFile, dataFile, wasmFile, kernelsFile, packagesFile } = await build({
		root: dir,
		imports: { runtime: relative('dist/runtime/index.js'), wasm: relative('wasm/lua.wasm') },
	});
	const config = unstable_readConfig({ config: path.join(dir, 'wrangler.jsonc') });
	const { workerOptions } = unstable_getMiniflareWorkerOptions(config);
	const modules: NonNullable<Extract<WorkerOptions['modules'], unknown[]>> = [
		{ type: 'ESModule', path: outFile },
		{ type: 'Data', path: dataFile },
		{ type: 'ESModule', path: path.join(root, 'dist', 'runtime', 'index.js') },
		{ type: 'CompiledWasm', path: wasmFile },
	];
	if (kernelsFile) {
		modules.push({ type: 'CompiledWasm', path: kernelsFile });
	}
	if (packagesFile) {
		modules.push({ type: 'ESModule', path: packagesFile, contents: await bundlePackages(packagesFile) });
	}
	const entry = path.resolve(dir, config.main ?? outFile);
	if (entry !== outFile) {
		// Miniflare runs the first module
		modules.unshift({ type: 'ESModule', path: entry, contents: await bundleEntry(entry) });
	}
	return {
		...(workerOptions as WorkerOptions),
		name: config.name,
		modulesRoot: root,
		modules,
		...overrides,
	} as WorkerOptions;
}

/** The Miniflare options of an example Worker. */
export function exampleWorker(name: string, overrides: Partial<WorkerOptions> = {}): Promise<WorkerOptions> {
	return workerIn(exampleDir(name), overrides);
}

/**
 * Starts Miniflare with example Workers, the first answering dispatchFetch. Trigger handlers are on, so tests can POST to
 * /cdn-cgi/local/scheduled and /cdn-cgi/local/email.
 */
export async function startWorkers(workers: WorkerOptions[], shared: SharedOptions = {}): Promise<Miniflare> {
	const mf = new Miniflare(convertV4MiniflareOptions({ unsafeTriggerHandlers: true, ...shared, workers }));
	await mf.ready;
	return mf;
}

/** Starts Miniflare with one example Worker. */
export async function startExample(name: string, overrides: Partial<WorkerOptions> = {}, shared: SharedOptions = {}): Promise<Miniflare> {
	return startWorkers([await exampleWorker(name, overrides)], shared);
}

/** A response's JSON body, typed for the test reading it. */
export async function json<T>(response: { json(): Promise<unknown>; }): Promise<T> {
	return await response.json() as T;
}
