// Bundles the npm packages a Worker's Lua requires, to run a build in Miniflare, which loads modules without resolving packages.
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';

// The parts of esbuild used here, as it is wrangler's dependency and not this package's
interface Resolved {
	path: string;
	namespace?: string;
	external?: boolean;
}
interface PluginBuild {
	onResolve(options: { filter: RegExp; }, callback: (args: { path: string; kind: string; }) => Resolved | undefined): void;
	onLoad(options: { filter: RegExp; namespace: string; }, callback: (args: { path: string; }) => { contents: string; loader: 'js'; }): void;
}
interface Esbuild {
	build(options: Record<string, unknown>): Promise<{ outputFiles: { text: string; }[]; }>;
}

const BUILTINS = new Set(builtinModules);
const REQUIRED = 'workers-lua-required-builtin';

// Node's modules stay imports for workerd to provide, by their node: names. A require of one becomes an import, as
// wrangler makes it, since a Worker has no require
const nodeBuiltins = {
	name: 'workers-lua-node-builtins',
	setup(build: PluginBuild) {
		build.onResolve({ filter: /^(?:node:)?[\w/]+$/ }, ({ path: name, kind }) => {
			const builtin = name.replace(/^node:/, '');
			if (!BUILTINS.has(builtin)) {
				return;
			}
			if (kind === 'require-call') {
				return { path: `node:${builtin}`, namespace: REQUIRED };
			}
			return { path: `node:${builtin}`, external: true };
		});
		build.onLoad({ filter: /.*/, namespace: REQUIRED }, ({ path: name }) => {
			return { contents: `import builtin from ${JSON.stringify(name)};\nmodule.exports = builtin;`, loader: 'js' };
		});
	},
};

export interface BundleOptions {
	/** The project directory, used to find esbuild when wranglerFile is not given. */
	root?: string;
	/** The wrangler the project uses, whose esbuild does the bundling. */
	wranglerFile?: string;
	/** The wrangler config's alias and define, which wrangler bundles with too. */
	alias?: Record<string, string>;
	define?: Record<string, string>;
}

function loadEsbuild(options: BundleOptions): Esbuild {
	const candidates: (() => Esbuild)[] = [];
	if (options.wranglerFile) {
		const wranglerFile = options.wranglerFile;
		candidates.push(() => createRequire(wranglerFile)('esbuild') as Esbuild);
	}
	if (options.root) {
		const req = createRequire(path.join(options.root, 'package.json'));
		candidates.push(() => req('esbuild') as Esbuild);
		candidates.push(() => createRequire(req.resolve('vite/package.json'))('esbuild') as Esbuild);
	}
	candidates.push(() => createRequire(import.meta.url)('esbuild') as Esbuild);
	for (const load of candidates) {
		try {
			return load();
		} catch {
			// try next candidate
		}
	}
	throw new Error('Bundling npm: packages for workers-lua test requires esbuild or wrangler to be installed');
}

/** The source of a build's packages module with its packages bundled in, resolved as wrangler dev resolves them. */
export async function bundlePackages(packagesFile: string, options: BundleOptions): Promise<string> {
	const esbuild = loadEsbuild(options);
	const result = await esbuild.build({
		entryPoints: [packagesFile],
		absWorkingDir: path.dirname(packagesFile),
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2024',
		platform: 'browser',
		conditions: ['workerd', 'worker', 'browser'],
		external: ['cloudflare:*'],
		alias: options.alias,
		define: { 'process.env.NODE_ENV': '"development"', ...options.define },
		plugins: [nodeBuiltins],
		logLevel: 'silent',
	});
	return result.outputFiles[0]?.text ?? '';
}
