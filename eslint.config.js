import nodecraft from '@nodecraft/eslint-config';
import globals from 'globals';

const jsonIgnore = ['**/*.json'];
function withJsonIgnore(configs) {
	return configs.map((config) => {
		return { ...config, ignores: [...(config.ignores || []), ...jsonIgnore] };
	});
}

// the typescript config repeats base; keep only its TypeScript additions so they layer over the node config
const base = new Set(nodecraft.configs.base);
const typescript = nodecraft.configs.typescript
	.filter(config => !base.has(config))
	.map((config) => {
		return { ...config, files: config.files ?? ['**/*.ts'] };
	});

export default [
	{
		ignores: [
			'**/dist/**',
			'**/build/**',
			'**/.wrangler/**',
			'.cache/**',
			'wasm/**',
			'**/target/**',
			'**/node_modules/**',
			'bench/out/**',
			'bench/apps/*/package-lock.json',
			'site/package-lock.json',
			// copies of examples/, which is linted where it is
			'site/public/examples/**',
		],
	},

	...withJsonIgnore(nodecraft.configs.base),
	...withJsonIgnore(nodecraft.configs.node),
	...typescript,
	...nodecraft.configs.json,

	{
		files: ['src/runtime/**'],
		rules: {
			// the runtime runs in workerd, which has the web platform APIs Node marks experimental
			'n/no-unsupported-features/node-builtins': 'off',
		},
	},
	{
		files: ['site/public/**'],
		languageOptions: { globals: globals.browser },
		rules: {
			// the website's script runs in browsers, not Node
			'n/no-unsupported-features/node-builtins': 'off',
		},
	},
	{
		files: ['bench/apps/cgull/build.mjs'],
		rules: {
			// imports cgull from the app's own node_modules, which only its npm install makes
			'n/no-missing-import': 'off',
		},
	},
];
