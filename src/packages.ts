// Bundles the npm packages a Worker's Lua requires, to run a build in Miniflare, which loads modules without resolving packages.
import { builtinModules } from 'node:module';
import path from 'node:path';

import type { PluginBuild } from 'esbuild';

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
	/** The wrangler config's alias and define, which wrangler bundles with too. */
	alias?: Record<string, string>;
	define?: Record<string, string>;
}

/** The source of a build's packages module with its packages bundled in, resolved as wrangler dev resolves them. */
export async function bundlePackages(packagesFile: string, options: BundleOptions = {}): Promise<string> {
	const esbuild = await import('esbuild');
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
