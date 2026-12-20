import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { luaWorker } from 'workers-lua/vitest';

export default defineConfig({
	plugins: [
		// builds build/worker.js first, and again when a Lua source changes
		luaWorker(),
		cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } }),
	],
});
