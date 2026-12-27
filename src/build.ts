// Generates the Worker's entry module: the Lua sources, the workers-lua library and the runtime that runs them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeCompiled } from './aot/index.js';
import {
	CONFIG_FILES,
	durableObjectClasses,
	findConfig,
	loadConfig,
	workerEntrypointClasses,
	workflowClasses,
} from './config.js';
import { LuaVM } from './runtime/lua-vm.js';
import { snapshotRuntime } from './runtime/worker.js';
import { writeEnvTypes } from './types.js';

import type { Kernel } from './aot/index.js';
import type { LoadedConfig } from './config.js';

export interface BuildOptions {
	/** The project directory, holding cloudflare.config.ts or a wrangler config. Defaults to the current directory. */
	root?: string;
	/** The directory of Lua sources, relative to root. Defaults to 'src'. */
	src?: string;
	/** The module that returns the handlers. Defaults to 'main' (src/main.lua). */
	main?: string;
	/** Where to write worker.js, relative to root. Defaults to 'build'. */
	outDir?: string;
	/** The config file, relative to root. Defaults to the first of cloudflare.config.ts, wrangler.jsonc, wrangler.json and wrangler.toml. */
	config?: string;
	/** The mode passed to a cloudflare.config.ts function config. */
	mode?: string;
	/** Module specifiers for the runtime and the VM, for a worker.js outside a project that depends on workers-lua. */
	imports?: { runtime: string; wasm: string; };
	/**
	 * Starts the Worker from a snapshot of the VM with its modules loaded, recorded at build time, rather than booting it:
	 * the first request takes half the time, and the upload is larger. Defaults to true.
	 */
	snapshot?: boolean;
	/**
	 * Includes Lua's compiler, for code that loads Lua source at runtime. Without it the Worker runs lua-core.wasm, 14 KB
	 * smaller gzipped. Defaults to whether your sources mention load, loadfile or dofile.
	 */
	compiler?: boolean;
	/** Compile numeric functions ahead of time, into kernels.wasm beside worker.js. Defaults to true. */
	aot?: boolean;
	/**
	 * Modules besides the sources, by module name, built with the worker.test module that production Workers leave out:
	 * for workers-lua test, which adds the test files and a main module that runs them.
	 */
	testModules?: Record<string, { source: string; path: string; }>;
}

export type ClassKind = 'DurableObject' | 'WorkerEntrypoint' | 'WorkflowEntrypoint';

export interface ExportedClass {
	name: string;
	kind: ClassKind;
	/** The methods the JavaScript class defines; undefined when the main module couldn't be loaded to list them. */
	methods?: string[];
}

export interface BuildResult {
	outFile: string;
	/** The Data module outFile imports: the VM's snapshot, or the modules' bytecode without one. */
	dataFile: string;
	/** Whether the Worker starts from a snapshot. */
	snapshot: boolean;
	/** The lua.wasm the Worker imports: lua.wasm, or lua-core.wasm without the compiler. */
	wasmFile: string;
	modules: string[];
	classes: ExportedClass[];
	/** RPC methods of the default entrypoint. */
	methods: string[];
	/** Why exports were read from the wrangler config alone, or why there is no snapshot, if either. */
	warning?: string;
	/** The compiled functions that outFile imports, when there are any. */
	kernelsFile?: string;
	/** The npm packages the sources require as npm:name. */
	packages: string[];
	/** The module that imports those packages, which outFile imports, when there are any. */
	packagesFile?: string;
	/** The functions compiled ahead of time. */
	kernels: Kernel[];
	/** LuaLS definitions of the env's bindings, from the wrangler config: build/types/env.lua. Not written by test builds. */
	typesFile?: string;
}

interface Description {
	handlers: string[];
	methods: string[];
	classes: Record<string, { kind: ClassKind | null; methods: string[]; }>;
}

const IDENTIFIER = /^[A-Z_$][\w$]*$/i;

// Stand-ins for the cloudflare: modules, which only exist in workerd, while the build loads the main module
const BUILD_IMPORTS = { 'cloudflare:workers': {}, 'cloudflare:sockets': {}, 'cloudflare:email': {} };
// cloudflare:email is imported only for sources that mention it
const USES_EMAIL = /cloudflare:email/;
// require('npm:name') with the name a literal; a match inside a string or comment imports a package nothing uses
const NPM_REQUIRE = /\brequire\s*(?:\(\s*)?(["'])npm:([^"'\s]+)\1/g;

// lua/ and wasm/ ship beside dist/, where this module is bundled
const libraryDir = path.resolve(import.meta.dirname, '..', 'lua');
const wasmFile = path.resolve(import.meta.dirname, '..', 'wasm', 'lua.wasm');
const coreWasmFile = path.resolve(import.meta.dirname, '..', 'wasm', 'lua-core.wasm');
// Functions that compile Lua source, which only lua.wasm can; matching inside strings and comments errs on the safe side
const LOADS_SOURCE = /\b(?:load|loadfile|dofile)\b/;

function ignoreRejection(): void {}

// Loads the main module and lists what it exports, for the build to export them in JavaScript
function describe(require: (name: string) => unknown, main: string, imports: Record<string, object>): Description | Error {
	try {
		type Dispatch = (event: string, ...args: unknown[]) => unknown;
		const run = require('worker.runtime') as Dispatch;
		const description = run('describe', main, imports);
		if (description instanceof Promise) {
			description.catch(ignoreRejection);
			return new Error('the main module waits on a promise as it loads');
		}
		return description as Description;
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

// Compiles a module to bytecode. Your modules keep their debug information for error messages and stacks; the
// library keeps only its line numbers (strip mode 2, a patch), for its frames in stacks, which keeps the Worker small
const DUMP = `local tobytes = require('js').tobytes
return function(source, chunkname, strip)
	return tobytes(string.dump(assert(load(source, chunkname, 't')), strip))
end`;

/**
 * Compiles every module in the real VM, so syntax errors fail the build rather than the first request, to bytecode
 * that saves the Worker parsing them. Then loads the main module to list its exports, which fails where the module's
 * top level uses what only workerd has: that comes back as an Error rather than thrown, since the Worker may still run.
 */
function compile(wasm: WebAssembly.Module, modules: Record<string, { source: string; path: string; library?: boolean; }>, main: string, packages: string[]): { chunks: Map<string, Uint8Array>; description: Description | Error; } {
	const vm = new LuaVM(wasm);
	for (const [name, module] of Object.entries(modules)) {
		vm.preload(name, module.source, `@${module.path}`);
	}
	vm.preload('workers-lua.dump', DUMP);
	const require = vm.global('require') as (name: string) => unknown;
	const dump = require('workers-lua.dump') as (source: string, chunkName: string, strip: false | 2) => Uint8Array;
	const chunks = new Map<string, Uint8Array>();
	for (const [name, module] of Object.entries(modules)) {
		chunks.set(name, dump(module.source, `@${module.path}`, module.library === true && 2));
	}
	// a package exists only once the Worker is bundled, so here each is empty, as the cloudflare: modules are
	const imports = { ...BUILD_IMPORTS, ...Object.fromEntries(packages.map(name => [`npm:${name}`, {}])) };
	return { chunks, description: describe(require, main, imports) };
}

function collectLua(dir: string, prefix: string[] = [], out = new Map<string, string>()): Map<string, string> {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectLua(full, [...prefix, entry.name], out);
		} else if (entry.name.endsWith('.lua') && !entry.name.endsWith('.test.lua')) {
			// tests stay out of the Worker; workers-lua test adds them
			const base = entry.name.slice(0, -4);
			// foo/init.lua is require('foo'), as package.path's ?/init.lua would find it
			const name = (base === 'init' && prefix.length > 0 ? prefix : [...prefix, base]).join('.');
			out.set(name, full);
		}
	}
	return out;
}

// Unchanged output keeps its timestamp, so wrangler dev doesn't reload for nothing
function writeIfChanged(file: string, data: Buffer): void {
	if (!fs.existsSync(file) || !data.equals(fs.readFileSync(file))) {
		fs.writeFileSync(file, data);
	}
}

// Random, so requests can't be made to collide in Lua's tables, and kept, so rebuilding unchanged sources changes nothing
function hashSeed(outDir: string): number {
	const file = path.join(outDir, 'hash-seed');
	if (!fs.existsSync(file) || fs.statSync(file).size !== 4) {
		fs.mkdirSync(outDir, { recursive: true });
		fs.writeFileSync(file, crypto.randomBytes(4));
	}
	return fs.readFileSync(file).readUInt32LE();
}

export function toPosix(file: string): string {
	return file.split(path.sep).join('/');
}

function configKind(name: string, durableObjects: string[], workflows: string[], entrypoints: string[]): ClassKind | undefined {
	if (durableObjects.includes(name)) {
		return 'DurableObject';
	}
	if (workflows.includes(name)) {
		return 'WorkflowEntrypoint';
	}
	if (entrypoints.includes(name)) {
		return 'WorkerEntrypoint';
	}
	return undefined;
}

// The classes to export: those the main module marks or the config names, with the methods Lua gives them
function exportedClasses(description: Description | Error, durableObjects: string[], workflows: string[], entrypoints: string[], configLabel: string): ExportedClass[] {
	if (description instanceof Error) {
		return [
			...durableObjects.map((name) => {
				return { name, kind: 'DurableObject' as const };
			}),
			...workflows.map((name) => {
				return { name, kind: 'WorkflowEntrypoint' as const, methods: ['run'] };
			}),
			...entrypoints.map((name) => {
				return { name, kind: 'WorkerEntrypoint' as const };
			}),
		];
	}
	const classes: ExportedClass[] = [];
	for (const [name, info] of Object.entries(description.classes)) {
		const fromConfig = configKind(name, durableObjects, workflows, entrypoints);
		if (info.kind && fromConfig && info.kind !== fromConfig) {
			throw new Error(`'${name}' is a ${info.kind} in Lua, but ${configLabel} uses it as a ${fromConfig}`);
		}
		const kind = info.kind ?? fromConfig;
		if (kind) {
			classes.push({ name, kind, methods: info.methods });
		}
	}
	for (const name of [...durableObjects, ...workflows, ...entrypoints]) {
		if (!description.classes[name]) {
			const subject = configLabel.startsWith('the ') ? `The ${configLabel.slice(4)}` : configLabel;
			throw new Error(`${subject} uses the class '${name}', which the main module doesn't export`);
		}
	}
	return classes.toSorted((left, right) => left.name.localeCompare(right.name));
}

function classExport({ name, kind, methods }: ExportedClass): string {
	const factory = kind === 'DurableObject' ? 'durableObject' : 'entrypoint';
	const list = methods ? `, ${JSON.stringify(methods)}` : '';
	return `export const ${name} = worker.${factory}(${JSON.stringify(name)}, workers.${kind}${list});`;
}

// The types of worker.js, for a TypeScript entry that imports it, such as a Hono app that mounts its fetch. Classes and
// RPC methods are any, as Lua has no types to give them.
function workerTypes(runtime: string, methods: string[], classes: ExportedClass[]): string {
	const lines = ['// Generated by workers-lua: the types of worker.js. Do not edit.'];
	if (methods.length > 0) {
		lines.push('declare const entrypoint: any;', 'export default entrypoint;');
	} else {
		lines.push(
			`import type { LuaWorker } from ${JSON.stringify(runtime)};`,
			'',
			'declare const handlers: LuaWorker[\'handlers\'];',
			'export default handlers;',
		);
	}
	for (const { name } of classes) {
		lines.push(`export declare const ${name}: any;`, `export type ${name} = any;`);
	}
	lines.push('');
	return lines.join('\n');
}

// The npm packages the sources require, in a stable order
function requiredPackages(sources: string[]): string[] {
	const names = new Set<string>();
	for (const source of sources) {
		for (const match of source.matchAll(NPM_REQUIRE)) {
			if (match[2]) {
				names.add(match[2]);
			}
		}
	}
	return [...names].toSorted((left, right) => left.localeCompare(right));
}

// The module that imports each package whole, for Lua to require by its npm: name
function packagesModule(packages: string[]): string {
	const lines = [
		'// Generated by workers-lua: the npm packages the Lua sources require. Do not edit.',
		...packages.map((name, i) => `import * as package${i} from ${JSON.stringify(name)};`),
		'',
		`export default { ${packages.map((name, i) => `${JSON.stringify(`npm:${name}`)}: package${i}`).join(', ')} };`,
		'',
	];
	return lines.join('\n');
}

export function buildWithConfig(options: BuildOptions, loaded?: LoadedConfig): BuildResult {
	const root = path.resolve(options.root ?? '.');
	const configFile = loaded?.file;
	const srcDir = path.resolve(root, options.src ?? 'src');
	const main = options.main ?? 'main';
	const outFile = path.resolve(root, options.outDir ?? 'build', 'worker.js');
	const imports = options.imports ?? { runtime: 'workers-lua/runtime', wasm: 'workers-lua/lua.wasm' };
	const config = loaded?.config ?? {};
	const configLabel = loaded?.format === 'cf' ? path.basename(loaded.file) : 'the wrangler config';
	// first, so an editor has the env's types while the sources don't build yet; a test build's copy would clash with them
	const typesFile = options.testModules ? undefined : writeEnvTypes(root, path.dirname(outFile), config, configFile);

	const library = collectLua(libraryDir);
	if (!options.testModules) {
		library.delete('worker.test');
	}
	const user = collectLua(srcDir);
	if (!user.has(main) && !options.testModules?.[main]) {
		throw new Error(`No main module: expected ${path.join(srcDir, `${main.replaceAll('.', '/')}.lua`)}`);
	}
	const modules: Record<string, { source: string; path: string; library?: boolean; }> = {};
	for (const [name, file] of library) {
		modules[name] = { source: fs.readFileSync(file, 'utf8'), path: `workers-lua/lua/${toPosix(path.relative(libraryDir, file))}`, library: true };
	}
	for (const [name, file] of user) {
		if (library.has(name)) {
			throw new Error(`${path.relative(root, file)} has the same module name as the workers-lua module '${name}'; rename it`);
		}
		modules[name] = { source: fs.readFileSync(file, 'utf8'), path: toPosix(path.relative(root, file)) };
	}
	for (const [name, module] of Object.entries(options.testModules ?? {})) {
		if (modules[name]) {
			throw new Error(`The test module ${module.path} has the same name as the module '${name}'`);
		}
		modules[name] = module;
	}
	const wasm = new WebAssembly.Module(fs.readFileSync(wasmFile));
	const packages = requiredPackages(Object.values(modules).filter(module => !module.library).map(module => module.source));
	const { chunks, description } = compile(wasm, modules, main, packages);
	const compiler = options.compiler ?? Object.values(modules).some(module => !module.library && LOADS_SOURCE.test(module.source));
	// the library's loops run on each request, but compiling them would grow every Worker
	const aot = writeCompiled(chunks, path.dirname(outFile), options.aot ?? true, { runtimeFile: compiler ? wasmFile : coreWasmFile, baseline: name => !modules[name]?.library });
	const kernels = aot.kernelsFile ? new WebAssembly.Module(fs.readFileSync(aot.kernelsFile)) : undefined;
	const email = Object.values(modules).some(module => !module.library && USES_EMAIL.test(module.source));
	const jsModules = { 'cloudflare:workers': 'workers', 'cloudflare:sockets': 'sockets', ...(email && { 'cloudflare:email': 'email' }) };
	const importsObject = `const imports = { ${Object.entries(jsModules).map(([name, local]) => `'${name}': ${local}`).join(', ')}${packages.length > 0 ? ', ...packages' : ''} };`;
	const runtimeWasmFile = aot.runtimeFile ?? (compiler ? wasmFile : coreWasmFile);
	let snapshot: Uint8Array | undefined;
	let snapshotError: unknown;
	if (options.snapshot ?? true) {
		try {
			// recorded with the lua.wasm the Worker runs, since the heap holds its function pointers
			snapshot = snapshotRuntime(new WebAssembly.Module(fs.readFileSync(runtimeWasmFile)), Object.fromEntries(chunks), kernels, hashSeed(path.dirname(outFile)));
		} catch (error) {
			snapshotError = error;
		}
	}

	const classes = exportedClasses(description, durableObjectClasses(config), workflowClasses(config), workerEntrypointClasses(config), configLabel);
	for (const { name } of classes) {
		if (!IDENTIFIER.test(name)) {
			throw new Error(`The exported class '${name}' must be named with a valid JavaScript identifier`);
		}
	}
	const methods = description instanceof Error ? [] : description.methods;
	let defaultExport = 'worker.handlers';
	if (methods.length > 0) {
		defaultExport = `worker.defaultEntrypoint(workers.WorkerEntrypoint, ${JSON.stringify(methods)})`;
	}

	const outDir = path.dirname(outFile);
	const snapshotFile = path.join(outDir, 'snapshot.bin');
	const bytecodeFile = path.join(outDir, 'modules.bin');
	let dataFile: string;
	let data: Uint8Array;
	let start: string[];
	if (snapshot) {
		dataFile = snapshotFile;
		data = snapshot;
		start = [
			'import snapshot from \'./snapshot.bin\';',
			'',
			importsObject,
			`const worker = createWorker({ wasm, ${kernels ? 'kernels, ' : ''}snapshot: new Uint8Array(snapshot), main: ${JSON.stringify(main)}, imports });`,
		];
	} else {
		// the modules' bytecode, one after another, and where each one is
		const index: Record<string, [number, number]> = {};
		let offset = 0;
		for (const [name, chunk] of chunks) {
			index[name] = [offset, chunk.length];
			offset += chunk.length;
		}
		dataFile = bytecodeFile;
		data = Buffer.concat(chunks.values().toArray());
		start = [
			'import bytecode from \'./modules.bin\';',
			'',
			`const index = ${JSON.stringify(index, null, '\t')};`,
			'const modules = Object.fromEntries(Object.entries(index).map(([name, [offset, length]]) => [name, new Uint8Array(bytecode, offset, length)]));',
			'',
			importsObject,
			`const worker = createWorker({ wasm, ${kernels ? 'kernels, ' : ''}modules, main: ${JSON.stringify(main)}, imports });`,
		];
	}

	let wasmImport = compiler ? imports.wasm : imports.wasm.replace(/lua\.wasm$/, 'lua-core.wasm');
	if (aot.runtimeFile) {
		wasmImport = `./${path.basename(aot.runtimeFile)}`;
	}
	const lines = [
		`// Generated by workers-lua from ${toPosix(path.relative(root, srcDir)) || '.'}. Do not edit.`,
		...Object.entries(jsModules).map(([name, local]) => `import * as ${local} from '${name}';`),
		`import wasm from ${JSON.stringify(wasmImport)};`,
		...(kernels ? ['import kernels from \'./kernels.wasm\';'] : []),
		...(packages.length > 0 ? ['import packages from \'./packages.js\';'] : []),
		`import { createWorker } from ${JSON.stringify(imports.runtime)};`,
		...start,
		'',
		`export default ${defaultExport};`,
		...classes.map(exported => classExport(exported)),
		'',
	];
	const output = lines.join('\n');

	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	writeIfChanged(outFile, Buffer.from(output));
	writeIfChanged(dataFile, Buffer.from(data));
	if (!options.testModules) {
		writeIfChanged(path.join(outDir, 'worker.d.ts'), Buffer.from(workerTypes(imports.runtime, methods, classes)));
	}
	// a file left from building the other way would be uploaded for nothing
	fs.rmSync(dataFile === snapshotFile ? bytecodeFile : snapshotFile, { force: true });
	// in a module of their own, so workers-lua test can bundle the packages and load the rest as it is
	const packagesFile = path.join(outDir, 'packages.js');
	if (packages.length > 0) {
		writeIfChanged(packagesFile, Buffer.from(packagesModule(packages)));
	} else {
		fs.rmSync(packagesFile, { force: true });
	}

	const warnings: string[] = [];
	if (description instanceof Error) {
		warnings.push(`couldn't load the main module to list its exports (${description.message}), so it exports only ${configLabel}'s classes, without RPC methods`);
	}
	if (snapshotError !== undefined) {
		warnings.push(`couldn't snapshot the VM (${snapshotError instanceof Error ? snapshotError.message : String(snapshotError)}), so the Worker boots it on its first request`);
	}
	const warning = warnings.length > 0 ? warnings.join('; ') : undefined;
	return { outFile, dataFile, snapshot: snapshot !== undefined, wasmFile: runtimeWasmFile, modules: Object.keys(modules), classes, methods, warning, kernelsFile: aot.kernelsFile, kernels: aot.kernels, packages, packagesFile: packages.length > 0 ? packagesFile : undefined, typesFile };
}

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
	const root = path.resolve(options.root ?? '.');
	const configFile = findConfig(root, options.config);
	const loaded = configFile ? await loadConfig(configFile, { root, mode: options.mode }) : undefined;
	return buildWithConfig(options, loaded);
}

export interface WatchCallbacks {
	onBuild?: (result: BuildResult) => void;
	onError?: (error: unknown) => void;
}

export interface WatchHandle {
	close(): void;
}

/**
 * Builds the Worker once and watches src/ (and the config file) for changes, rebuilding on edit. Useful alongside
 * `cf dev` when not using Vite, since cloudflare.config.ts has no build command hook.
 */
export async function watchBuild(options: BuildOptions = {}, callbacks: WatchCallbacks = {}): Promise<WatchHandle> {
	const root = path.resolve(options.root ?? '.');
	const srcDir = path.resolve(root, options.src ?? 'src');
	const configFile = findConfig(root, options.config);
	const configNames = options.config && configFile ? [path.basename(configFile)] : CONFIG_FILES;
	const configDir = configFile ? path.dirname(configFile) : root;

	const run = async () => {
		try {
			const result = await build(options);
			callbacks.onBuild?.(result);
		} catch (error) {
			callbacks.onError?.(error);
		}
	};
	await run();

	let timer: ReturnType<typeof setTimeout> | undefined;
	let queue = Promise.resolve();
	const trigger = () => {
		if (timer) {
			clearTimeout(timer);
		}
		timer = setTimeout(() => {
			timer = undefined;
			queue = queue.then(run);
		}, 50);
	};

	const watchers: fs.FSWatcher[] = [];
	if (fs.existsSync(srcDir)) {
		watchers.push(fs.watch(srcDir, { recursive: true }, (_event, filename) => {
			if (!filename || (filename.endsWith('.lua') && !filename.endsWith('.test.lua'))) {
				trigger();
			}
		}));
	}
	if (fs.existsSync(configDir)) {
		watchers.push(fs.watch(configDir, (_event, filename) => {
			if (!filename || configNames.includes(filename)) {
				trigger();
			}
		}));
	}

	return {
		close() {
			if (timer) {
				clearTimeout(timer);
			}
			for (const watcher of watchers) {
				watcher.close();
			}
		},
	};
}
