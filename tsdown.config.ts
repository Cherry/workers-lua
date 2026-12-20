import { defineConfig } from 'tsdown';

export default defineConfig([
	{
		entry: { index: 'src/index.ts', cli: 'src/cli.ts', vite: 'src/vite.ts', vitest: 'src/vitest.ts' },
		outDir: 'dist',
		platform: 'node',
		fixedExtension: false,
		sourcemap: true,
		dts: true,
		outputOptions: {
			banner: chunk => (chunk.name === 'cli' ? '#!/usr/bin/env node' : ''),
		},
	},
	{
		// imported by the generated worker.js, so it runs in workerd and must not use Node
		entry: { index: 'src/runtime/index.ts' },
		outDir: 'dist/runtime',
		platform: 'neutral',
		fixedExtension: false,
		// bundled into every Worker, which wrangler doesn't minify by default
		minify: true,
		sourcemap: true,
		dts: true,
	},
]);
