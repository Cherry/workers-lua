// Runs a project's *.test.lua files inside its Worker, in workerd through Miniflare, with the bindings of its
// cloudflare.config.ts or wrangler config.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

import { buildWithConfig, toPosix } from './build.js';
import { findConfig, loadConfig } from './config.js';
import { bundlePackages } from './packages.js';

import type { LoadedConfig, ParsedCloudflareWorker } from './config.js';

export interface TestOptions {
	/** The project directory, holding cloudflare.config.ts or a wrangler config. Defaults to the current directory. */
	root?: string;
	/** The directory of Lua sources, relative to root. Defaults to 'src'. */
	src?: string;
	/** The module that returns the handlers. Defaults to 'main'. */
	main?: string;
	/** The config file, relative to root. */
	config?: string;
	/** The mode passed to a cloudflare.config.ts function config. */
	mode?: string;
	/** Runs only the tests whose names contain this text. */
	filter?: string;
}

export interface TestResult {
	/** The test file, relative to root. */
	file: string;
	/** The test's name, after the names of the describe blocks around it, joined by ' > '. */
	name: string;
	ok: boolean;
	error?: string;
	/** Where the failure was raised in your code, as file:line, innermost first. */
	frames?: string[];
}

export interface TestRun {
	/** The test files found, relative to root. */
	files: string[];
	results: TestResult[];
}

const RUNNER = 'workers-lua.test-runner';
const METHOD = 'workersLuaTest';
const packageDir = path.resolve(import.meta.dirname, '..');

interface Runner {
	[METHOD](filter: string): Promise<TestResult[]>;
}

function byPath(first: string, second: string): number {
	return first.localeCompare(second);
}

// Test files beside the sources and in test/, in a stable order
function testFiles(root: string, dirs: string[]): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory() && entry.name !== 'node_modules') {
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith('.test.lua')) {
				files.push(full);
			}
		}
	};
	for (const dir of new Set(dirs.map(name => path.resolve(root, name)))) {
		if (fs.existsSync(dir)) {
			walk(dir);
		}
	}
	return files.toSorted(byPath);
}

// The main module of the test build: the Worker's own, with an RPC method that runs the tests
function runnerSource(main: string, files: { module: string; path: string; }[]): string {
	const list = files.map(({ module, path: file }) => `{ module = ${JSON.stringify(module)}, path = ${JSON.stringify(file)} }`);
	return `local main = require(${JSON.stringify(main)})
local test = require('worker.test')
local runner = {}
for key, value in pairs(main) do
	runner[key] = value
end
function runner:${METHOD}(filter)
	return test.run({ ${list.join(', ')} }, main, self.env, self.ctx, filter)
end
return runner
`;
}

function commonAncestor(first: string, second: string): string {
	const left = first.split(path.sep);
	const right = second.split(path.sep);
	let i = 0;
	while (i < left.length && i < right.length && left[i] === right[i]) {
		i++;
	}
	return left.slice(0, i).join(path.sep) || path.parse(first).root;
}

// wrangler from the project, and the miniflare it runs, so the tests run in the workerd the project develops with
async function loadWrangler(root: string) {
	let wranglerFile: string;
	try {
		wranglerFile = createRequire(path.join(root, 'package.json')).resolve('wrangler');
	} catch {
		throw new Error('workers-lua test runs the tests with wrangler, which the project should depend on: npm install -D wrangler');
	}
	const miniflareFile = createRequire(wranglerFile).resolve('miniflare');
	const wrangler = await import(pathToFileURL(wranglerFile).href) as typeof import('wrangler');
	const miniflare = await import(pathToFileURL(miniflareFile).href) as typeof import('miniflare');
	return { wrangler, miniflare };
}

// miniflare from cf (or directly, or from wrangler), so cf projects don't need wrangler installed to run Lua tests
async function loadMiniflare(root: string) {
	const projectReq = createRequire(path.join(root, 'package.json'));
	const resolveCandidates = [
		() => createRequire(projectReq.resolve('cf/package.json')).resolve('miniflare'),
		() => projectReq.resolve('miniflare'),
		() => createRequire(projectReq.resolve('wrangler')).resolve('miniflare'),
		() => createRequire(import.meta.url).resolve('miniflare'),
	];
	let miniflareFile: string | undefined;
	for (const resolve of resolveCandidates) {
		try {
			miniflareFile = resolve();
			break;
		} catch {
			// try next
		}
	}
	if (!miniflareFile) {
		throw new Error('workers-lua test runs the tests with miniflare (via cf or wrangler): npm install -D cf');
	}
	const miniflare = await import(pathToFileURL(miniflareFile).href) as typeof import('miniflare');
	let newest: string | undefined;
	try {
		const workerd = createRequire(miniflareFile)('workerd') as { compatibilityDate?: string; };
		newest = workerd.compatibilityDate;
	} catch {
		// workerd compatibilityDate optional
	}
	return { miniflare, newest };
}

function localSecrets(root: string, mode?: string) {
	const read = (name: string) => {
		const file = path.join(root, name);
		return fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) as Record<string, string> : undefined;
	};
	const devVars = (mode && read(`.dev.vars.${mode}`)) || read('.dev.vars');
	const localEnv = {
		...read('.env'),
		...read('.env.local'),
		...(mode && read(`.env.${mode}`)),
		...(mode && read(`.env.${mode}.local`)),
	};
	return { devVars, localEnv };
}

function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let start = 0;
	// A trigger ends at "; END;", even when its body contains CASE ... END expressions.
	let creating = false;
	let trigger = false;
	let afterSemicolon = false;
	let quote: string | undefined;
	let i = 0;
	while (i < sql.length) {
		const ch = sql.charAt(i);
		const next = sql[i + 1];
		if (quote) {
			if (ch === quote) {
				if (next === quote) {
					i += 2;
					continue;
				}
				quote = undefined;
			}
			i++;
			continue;
		}
		if (ch === '-' && next === '-') {
			const end = sql.indexOf('\n', i + 2);
			i = end === -1 ? sql.length : end + 1;
			continue;
		}
		if (ch === '/' && next === '*') {
			const end = sql.indexOf('*/', i + 2);
			i = end === -1 ? sql.length : end + 2;
			continue;
		}
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (/[a-z_]/i.test(ch)) {
			const from = i++;
			while (i < sql.length && /[\w$]/.test(sql.charAt(i))) {
				i++;
			}
			const word = sql.slice(from, i).toUpperCase();
			if (creating && word === 'TRIGGER') {
				trigger = true;
			} else if (afterSemicolon && word === 'END') {
				trigger = false;
			}
			creating = word === 'CREATE' || (creating && (word === 'TEMP' || word === 'TEMPORARY'));
			afterSemicolon = false;
			continue;
		}
		creating = false;
		afterSemicolon = trigger && ch === ';';
		if (afterSemicolon) {
			i++;
			continue;
		}
		if (['\'', '"', '`', '['].includes(ch)) {
			quote = ch === '[' ? ']' : ch;
			i++;
			continue;
		}
		if (ch === ';') {
			const statement = sql.slice(start, i).trim();
			if (statement) {
				statements.push(statement);
			}
			start = i + 1;
		}
		i++;
	}
	const tail = sql.slice(start).trim();
	if (tail) {
		statements.push(tail);
	}
	return statements;
}

function miniflareExports(exports: ParsedCloudflareWorker['exports']): Record<string, Record<string, unknown>> | undefined {
	if (!exports) {
		return undefined;
	}
	const result: Record<string, Record<string, unknown>> = {};
	for (const [name, exported] of Object.entries(exports)) {
		if (exported.type === 'durable-object' && 'container' in exported) {
			const { container: _, ...rest } = exported;
			result[name] = rest;
		} else {
			result[name] = exported;
		}
	}
	return result;
}

async function runCfTests(
	root: string,
	loaded: LoadedConfig,
	workerConfig: ParsedCloudflareWorker,
	options: TestOptions,
	testModules: Record<string, { source: string; path: string; }>,
): Promise<TestResult[]> {
	const configFile = loaded.file;
	const src = options.src ?? 'src';
	const outDir = path.join(root, 'build', 'test');
	const runtimeFile = path.join(packageDir, 'dist', 'runtime', 'index.js');
	const result = buildWithConfig({
		root,
		src,
		main: RUNNER,
		outDir: path.relative(root, outDir),
		config: configFile,
		mode: options.mode,
		imports: { runtime: './runtime.js', wasm: './lua.wasm' },
		testModules,
	}, loaded);
	if (!result.methods.includes(METHOD)) {
		throw new Error(`The test build has no ${METHOD} method: ${result.warning ?? 'the main module could not be loaded'}`);
	}

	const { miniflare, newest } = await loadMiniflare(root);
	const { devVars, localEnv } = localSecrets(root, options.mode);
	const env = miniflare.resolveLocalBindings(workerConfig.env as Parameters<typeof miniflare.resolveLocalBindings>[0], {
		workerName: workerConfig.name,
		localEnv,
		devVars,
		mode: options.mode,
		remoteBindings: false,
		logger: console,
	});
	const modules: Record<string, { type: 'esm' | 'data' | 'wasm'; contents: string | Uint8Array<ArrayBuffer>; }> = {
		'worker.js': { type: 'esm', contents: fs.readFileSync(result.outFile, 'utf8') },
		[path.basename(result.dataFile)]: { type: 'data', contents: new Uint8Array(fs.readFileSync(result.dataFile)) },
		'runtime.js': { type: 'esm', contents: fs.readFileSync(runtimeFile, 'utf8') },
		[path.basename(result.wasmFile)]: { type: 'wasm', contents: new Uint8Array(fs.readFileSync(result.wasmFile)) },
	};
	if (result.kernelsFile) {
		modules[path.basename(result.kernelsFile)] = { type: 'wasm', contents: new Uint8Array(fs.readFileSync(result.kernelsFile)) };
	}
	if (result.packagesFile) {
		const contents = await bundlePackages(result.packagesFile);
		modules[path.basename(result.packagesFile)] = { type: 'esm', contents };
	}

	const compatibilityDate = !workerConfig.compatibilityDate || (newest && workerConfig.compatibilityDate > newest)
		? (newest ?? '2026-01-01')
		: workerConfig.compatibilityDate;
	type MiniflareOpts = ConstructorParameters<typeof miniflare.Miniflare>[0];
	type NativeWorker = Extract<MiniflareOpts, { workers: unknown[]; }>['workers'][number];
	type NativeExports = Extract<NativeWorker, { config: { exports?: unknown; }; }>['config']['exports'];
	const mf = new miniflare.Miniflare({
		enableDevRegistry: false,
		workers: [{
			config: {
				name: workerConfig.name,
				compatibilityDate,
				...(workerConfig.compatibilityFlags && { compatibilityFlags: workerConfig.compatibilityFlags }),
				env,
				...(workerConfig.exports && { exports: miniflareExports(workerConfig.exports) as NativeExports }),
				manifest: { mainModule: 'worker.js', modules },
			},
		}],
	});
	try {
		const migrationsDir = path.resolve(path.dirname(configFile), 'migrations');
		if (fs.existsSync(migrationsDir)) {
			const migrations = fs.readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).toSorted(byPath);
			const databases = Object.entries(workerConfig.env ?? {}).filter(([, entry]) => entry.type === 'd1');
			if (migrations.length > 0 && databases.length > 1) {
				throw new Error('Cannot assign migrations/ to multiple D1 bindings in cloudflare.config.ts. Use a Wrangler config with migrations_dir per binding.');
			}
			for (const [binding] of databases) {
				const db = await mf.getD1Database(binding);
				for (const migration of migrations) {
					const statements = splitSqlStatements(fs.readFileSync(path.join(migrationsDir, migration), 'utf8'));
					if (statements.length > 0) {
						await db.batch(statements.map(statement => db.prepare(statement)));
					}
				}
			}
		}
		const entrypoint: unknown = await mf.getWorker();
		return await (entrypoint as Runner)[METHOD](options.filter ?? '');
	} finally {
		await mf.dispose();
	}
}

/** Builds the Worker with its *.test.lua files (from src/ and test/) and runs them in workerd. */
export async function runTests(options: TestOptions = {}): Promise<TestRun> {
	const root = path.resolve(options.root ?? '.');
	const src = options.src ?? 'src';
	const configFile = findConfig(root, options.config);
	if (!configFile) {
		throw new Error(`No cloudflare.config.ts or wrangler config in ${root}`);
	}
	const files = testFiles(root, [src, 'test']);
	if (files.length === 0) {
		return { files: [], results: [] };
	}
	const testModules: Record<string, { source: string; path: string; }> = {};
	const list = files.map((file) => {
		const relative = toPosix(path.relative(root, file));
		const module = relative.slice(0, -'.lua'.length).replaceAll('/', '.');
		testModules[module] = { source: fs.readFileSync(file, 'utf8'), path: relative };
		return { module, path: relative };
	});
	testModules[RUNNER] = { source: runnerSource(options.main ?? 'main', list), path: 'workers-lua/test-runner.lua' };

	const loaded = await loadConfig(configFile, { root, mode: options.mode });
	if (loaded.format === 'cf') {
		if (!loaded.parsed?.worker) {
			throw new Error(`${path.basename(configFile)} has no worker configuration`);
		}
		const results = await runCfTests(root, loaded, loaded.parsed.worker, options, testModules);
		return { files: list.map(({ path: file }) => file), results };
	}

	const outDir = path.join(root, 'build', 'test');
	// relative imports, since Miniflare loads modules from disk without resolving packages
	const importPath = (file: string) => {
		const relative = toPosix(path.relative(outDir, file));
		return relative.startsWith('.') ? relative : `./${relative}`;
	};
	const runtimeFile = path.join(packageDir, 'dist', 'runtime', 'index.js');
	const result = buildWithConfig({
		root,
		src,
		main: RUNNER,
		outDir: path.relative(root, outDir),
		config: configFile,
		imports: { runtime: importPath(runtimeFile), wasm: importPath(path.join(packageDir, 'wasm', 'lua.wasm')) },
		testModules,
	}, loaded);
	if (!result.methods.includes(METHOD)) {
		throw new Error(`The test build has no ${METHOD} method: ${result.warning ?? 'the main module could not be loaded'}`);
	}

	const { wrangler, miniflare } = await loadWrangler(root);
	const config = wrangler.unstable_readConfig({ config: configFile });
	const { workerOptions } = wrangler.unstable_getMiniflareWorkerOptions(config);
	type WorkerOptions = Extract<Parameters<typeof miniflare.convertV4MiniflareOptions>[0], { workers: unknown; }>['workers'][number];
	// a date past what the installed workerd knows (init writes today's) runs at its newest, as wrangler dev does
	const newest = wrangler.unstable_getDevCompatibilityDate();
	const modules: { type: 'ESModule' | 'Data' | 'CompiledWasm'; path: string; contents?: string; }[] = [
		{ type: 'ESModule', path: result.outFile },
		{ type: 'Data', path: result.dataFile },
		{ type: 'ESModule', path: runtimeFile },
		{ type: 'CompiledWasm', path: result.wasmFile },
	];
	if (result.kernelsFile) {
		modules.push({ type: 'CompiledWasm', path: result.kernelsFile });
	}
	if (result.packagesFile) {
		// Miniflare loads these modules from disk, where wrangler dev would bundle the packages this one imports
		const contents = await bundlePackages(result.packagesFile, { alias: config.alias, define: config.define });
		modules.push({ type: 'ESModule', path: result.packagesFile, contents });
	}
	const worker = {
		...(workerOptions as WorkerOptions),
		...(config.compatibility_date && config.compatibility_date > newest && { compatibilityDate: newest }),
		name: config.name,
		modulesRoot: commonAncestor(outDir, packageDir),
		modules,
	} as WorkerOptions;
	const mf = new miniflare.Miniflare(miniflare.convertV4MiniflareOptions({ workers: [worker] }));
	try {
		// storage starts empty, so D1 gets the schema wrangler d1 migrations apply --local would make
		for (const database of config.d1_databases) {
			const dir = path.resolve(path.dirname(configFile), database.migrations_dir ?? 'migrations');
			if (!fs.existsSync(dir)) {
				continue;
			}
			const db = await mf.getD1Database(database.binding);
			for (const migration of fs.readdirSync(dir).filter(name => name.endsWith('.sql')).toSorted(byPath)) {
				const statements = wrangler.unstable_splitSqlQuery(fs.readFileSync(path.join(dir, migration), 'utf8'));
				if (statements.length > 0) {
					await db.batch(statements.map(statement => db.prepare(statement)));
				}
			}
		}
		// the runner module gives the default entrypoint this method
		const entrypoint: unknown = await mf.getWorker();
		const results = await (entrypoint as Runner)[METHOD](options.filter ?? '');
		return { files: list.map(({ path: file }) => file), results };
	} finally {
		await mf.dispose();
	}
}
