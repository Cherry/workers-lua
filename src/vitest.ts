// Re-exports the Vite/Vitest plugin for testing a Lua Worker with vitest and @cloudflare/vitest-plugin.
export { luaWorker } from './vite.js';
export type {
	LuaWorkerContext,
	LuaWorkerPlugin,
	ViteDevServer,
	ViteWatcher,
} from './vite.js';
