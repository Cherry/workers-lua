import path from 'node:path';
import { parseArgs } from 'node:util';

import { build, watchBuild } from './build.js';
import { init } from './init.js';
import { runTests } from './test.js';
import { types } from './types.js';

import type { BuildResult } from './build.js';

const USAGE = `Usage: workers-lua <command> [options]

Commands:
  build    Generate the Worker (build/worker.js) from the Lua sources in src/
  test     Run the *.test.lua files in src/ and test/ inside the Worker, in workerd, with the bindings of
           cloudflare.config.ts or the wrangler config; test <text> runs the tests whose names contain text
  types    Write build/types/env.lua, the types of the env's bindings for the Lua language server,
           without building (the build writes it too)
  init     Create a wrangler config (or cloudflare.config.ts with --cf), src/main.lua, test/main.test.lua
           and a .luarc.json in a directory

Options for build (test takes --root, --src, --main, --config and --mode; types takes --root, --out, --config and --mode):
  --root <dir>     The project directory (default: .)
  --src <dir>      The directory of Lua sources (default: src)
  --main <module>  The module that returns the handlers (default: main)
  --out <dir>      The output directory (default: build)
  --config <file>  The config file (default: cloudflare.config.ts, wrangler.jsonc, wrangler.json or wrangler.toml)
  --mode <name>    The mode passed to a cloudflare.config.ts function config
  --watch          Rebuild when Lua sources or the config file change (for build)
  --cf             Scaffold cloudflare.config.ts instead of wrangler.jsonc (for init)
  --no-snapshot    Boot the VM on the first request instead of starting from a snapshot: a smaller upload,
                   and a slower first request
  --compiler       Include Lua's compiler, for code that loads source with load() in ways the build can't see
  --no-aot         Don't compile Lua functions to WebAssembly ahead of time
`;

function logBuild(result: BuildResult): void {
	if (result.warning) {
		console.warn(`workers-lua: warning: ${result.warning}`);
	}
	const names = result.classes.map(({ name, kind }) => `${name} (${kind})`);
	const classes = names.length > 0 ? `, exporting ${names.join(', ')}` : '';
	console.log(`workers-lua: built ${path.relative(process.cwd(), result.outFile)} from ${result.modules.length} modules${classes}`);
	if (result.kernels.length > 0) {
		const kernels = result.kernels.map(({ module, line, name }) => `${name ?? 'function'} (${module}:${line})`);
		console.log(`workers-lua: compiled ${kernels.join(', ')} to WebAssembly`);
	}
}

// Prints each result, with a failure's message and where it was raised, and sets the exit code
function report(files: string[], results: Awaited<ReturnType<typeof runTests>>['results']): void {
	if (files.length === 0) {
		console.error('workers-lua: no tests: name test files *.test.lua, in src/ or test/');
		process.exitCode = 1;
		return;
	}
	let file: string | undefined;
	for (const result of results) {
		if (result.file !== file) {
			file = result.file;
			console.log(file);
		}
		if (result.ok) {
			console.log(`  ✓ ${result.name}`);
		} else {
			console.log(`  ✗ ${result.name}`);
			console.log(`      ${result.error ?? 'failed'}`);
			for (const frame of result.frames ?? []) {
				console.log(`        at ${frame}`);
			}
		}
	}
	const failed = results.filter(result => !result.ok).length;
	if (results.length === 0) {
		console.error('workers-lua: no tests match');
		process.exitCode = 1;
	} else {
		console.log(`\n${results.length - failed} passed, ${failed} failed, in ${files.length} files`);
	}
	if (failed > 0) {
		process.exitCode = 1;
	}
}

async function main(): Promise<void> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		allowNegative: true,
		options: {
			root: { type: 'string' },
			src: { type: 'string' },
			main: { type: 'string' },
			out: { type: 'string' },
			config: { type: 'string' },
			mode: { type: 'string' },
			watch: { type: 'boolean', short: 'w' },
			cf: { type: 'boolean' },
			snapshot: { type: 'boolean', default: true },
			compiler: { type: 'boolean' },
			aot: { type: 'boolean', default: true },
			help: { type: 'boolean', short: 'h' },
		},
	});
	const [command, dir] = positionals;

	if (command === 'build') {
		const buildOptions = { root: values.root, src: values.src, main: values.main, outDir: values.out, config: values.config, mode: values.mode, snapshot: values.snapshot, compiler: values.compiler, aot: values.aot };
		if (values.watch) {
			const handle = await watchBuild(buildOptions, {
				onBuild: logBuild,
				onError: (error) => {
					console.error(`workers-lua: ${error instanceof Error ? error.message : String(error)}`);
				},
			});
			console.log('workers-lua: watching for changes...');
			await new Promise<void>((resolve) => {
				const stop = () => {
					handle.close();
					resolve();
				};
				process.once('SIGINT', stop);
				process.once('SIGTERM', stop);
			});
		} else {
			logBuild(await build(buildOptions));
		}
	} else if (command === 'test') {
		const { files, results } = await runTests({ root: values.root, src: values.src, main: values.main, config: values.config, mode: values.mode, filter: dir });
		report(files, results);
	} else if (command === 'types') {
		const file = await types({ root: values.root, outDir: values.out, config: values.config, mode: values.mode });
		console.log(`workers-lua: wrote ${path.relative(process.cwd(), file)}`);
	} else if (command === 'init') {
		const written = init(dir, { cf: values.cf });
		console.log(written.length > 0 ? `workers-lua: created ${written.join(', ')}` : 'workers-lua: nothing to create, the files exist');
	} else {
		console.log(USAGE);
		if (!values.help) {
			process.exitCode = 1;
		}
	}
}

try {
	await main();
} catch (error) {
	console.error(`workers-lua: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}
