// Turns Lua modules into a Worker: the handlers to export as default, and the classes to export by name.
import { LuaVM, finalizationRegistry } from './lua-vm.js';

export interface LuaModule {
	source: string;
	/** Shown in error messages and tracebacks; defaults to the module name. */
	path?: string;
}

export interface WorkerOptions {
	/** The compiled lua.wasm, as `import wasm from 'workers-lua/lua.wasm'` gives it. */
	wasm: WebAssembly.Module;
	/** The project's compiled Lua functions, kernels.wasm, when the build made one. */
	kernels?: WebAssembly.Module;
	/** Lua modules by require() name, including the workers-lua library in lua/: sources, or bytecode the build made. */
	modules?: Record<string, LuaModule | string | Uint8Array>;
	/** A booted VM with the modules loaded, which the build recorded with snapshotRuntime(), in place of modules. */
	snapshot?: Uint8Array;
	/** The module whose returned table holds the handlers and classes. */
	main: string;
	/** JavaScript modules Lua can require() by name, such as cloudflare:sockets. */
	imports?: Record<string, unknown>;
}

interface DurableObjectState {
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** What the base classes from cloudflare:workers set on an instance. */
interface Instance {
	ctx: unknown;
	env: unknown;
}

type BaseClass = abstract new (ctx: never, env: never) => object;

/** The events a Worker's default export handles, called with (event, env, ctx). */
export const HANDLERS = ['fetch', 'scheduled', 'queue', 'email', 'tail', 'connect'] as const;

// Durable Object methods to call when the build couldn't list the class's own
const DURABLE_OBJECT_EVENTS = ['fetch', 'alarm', 'webSocketMessage', 'webSocketClose', 'webSocketError'];

// For copies of a promise whose rejection is reported where the original is awaited
function ignoreRejection(): void {}

// A promise of what a call returns or throws, for callers that expect one
function settle(call: () => unknown): Promise<unknown> {
	try {
		return Promise.resolve(call());
	} catch (error) {
		return Promise.reject(error as Error);
	}
}

function defineMethods(Class: BaseClass, methods: readonly string[], call: (instance: Instance, method: string, args: unknown[]) => unknown): void {
	for (const method of methods) {
		if (method === 'constructor') {
			continue;
		}
		Object.defineProperty(Class.prototype, method, {
			value: function(this: Instance, ...args: unknown[]) {
				return call(this, method, args);
			},
			writable: true,
			configurable: true,
		});
	}
}

export interface LuaWorker {
	/** The handlers to `export default` when the main module has no RPC methods. */
	handlers: Record<Exclude<(typeof HANDLERS)[number], 'fetch'>, (event: unknown, env: unknown, ctx: unknown) => Promise<unknown>> & {
		fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
	};
	/** A default export class for a main module with RPC methods, extending WorkerEntrypoint. */
	defaultEntrypoint(Base: BaseClass, methods: readonly string[]): BaseClass;
	/** A WorkerEntrypoint or WorkflowEntrypoint class backed by the Lua class the main module exports as name. */
	entrypoint(name: string, Base: BaseClass, methods: readonly string[]): BaseClass;
	/** A Durable Object class backed by the Lua class the main module exports as name. */
	durableObject(name: string, Base: BaseClass, methods?: readonly string[]): BaseClass;
}

type Dispatch = (event: string, ...args: unknown[]) => unknown;

// What a snapshot records after the modules are preloaded, and a Worker replays
function loadRuntime(vm: LuaVM): Dispatch {
	const require = vm.global('require') as (name: string) => unknown;
	return require('worker.runtime') as Dispatch;
}

/**
 * Boots a VM with the modules and the workers-lua runtime loaded, and records it, for a Worker to start from rather than
 * boot: that skips most of the wasm a first request would otherwise compile. Lua code doesn't run until the main module
 * is required, so its top level still runs in the Worker.
 */
export function snapshotRuntime(wasm: WebAssembly.Module, modules: Record<string, Uint8Array>, kernels?: WebAssembly.Module): Uint8Array {
	const vm = new LuaVM(wasm, { record: true, kernels });
	for (const [name, module] of Object.entries(modules)) {
		vm.preload(name, module);
	}
	vm.record();
	loadRuntime(vm);
	return vm.snapshot();
}

export function createWorker(options: WorkerOptions): LuaWorker {
	let dispatch: Dispatch | undefined;
	let ready: Promise<unknown> | undefined;
	let current: LuaVM | undefined;

	// Starts Lua with the first request (starting it as the module loads measured slower in workerd), and again after a crash
	function boot(): Dispatch {
		if (dispatch && !current?.broken) {
			return dispatch;
		}
		ready = undefined;
		const vm = new LuaVM(options.wasm, { snapshot: options.snapshot, kernels: options.kernels });
		for (const [name, module] of Object.entries(options.modules ?? {})) {
			if (module instanceof Uint8Array || typeof module === 'string') {
				vm.preload(name, module);
			} else {
				vm.preload(name, module.source, module.path ? `@${module.path}` : `=${name}`);
			}
		}
		current = vm;
		const run = loadRuntime(vm);
		vm.live();
		const init = run('init', options.main, options.imports);
		if (init instanceof Promise) {
			// a main module that failed while waiting is loaded again by the next request
			ready = init.catch((error: unknown) => {
				dispatch = undefined;
				ready = undefined;
				throw error;
			});
		}
		dispatch = run;
		return run;
	}

	// Lua's result, or a promise of it when Lua waited: no promise for a call that didn't, which saves microtask turns
	function run(event: string, ...args: unknown[]): unknown {
		const fn = boot();
		if (ready) {
			return ready.then(() => fn(event, ...args));
		}
		return fn(event, ...args);
	}

	function handle(name: string, event: unknown, env: unknown, ctx: unknown): Promise<unknown> {
		if (name === 'fetch') {
			return settle(() => run('fetch', event, env, ctx));
		}
		return settle(() => run('event', name, event, env, ctx));
	}

	const handlers = Object.fromEntries(HANDLERS.map(name => [
		name,
		(event: unknown, env: unknown, ctx: unknown) => handle(name, event, env, ctx),
	])) as LuaWorker['handlers'];

	function defaultEntrypoint(Base: BaseClass, methods: readonly string[]): BaseClass {
		class LuaDefaultEntrypoint extends Base {}
		defineMethods(LuaDefaultEntrypoint, HANDLERS, (instance, method, [event]) => handle(method, event, instance.env, instance.ctx));
		defineMethods(LuaDefaultEntrypoint, methods, (instance, method, args) => run('rpc', instance.ctx, instance.env, method, ...args));
		return LuaDefaultEntrypoint;
	}

	function entrypoint(name: string, Base: BaseClass, methods: readonly string[]): BaseClass {
		class LuaEntrypoint extends Base {}
		defineMethods(LuaEntrypoint, methods, (instance, method, args) => run('call', name, instance.ctx, instance.env, method, ...args));
		return LuaEntrypoint;
	}

	const released = finalizationRegistry<Promise<unknown>>((id) => {
		id.then(value => run('release', value)).catch(ignoreRejection);
	});
	const objectIds = new WeakMap<object, Promise<unknown>>();

	function durableObject(name: string, Base: BaseClass, methods: readonly string[] = DURABLE_OBJECT_EVENTS): BaseClass {
		class LuaDurableObject extends Base {
			constructor(ctx: DurableObjectState, env: never) {
				super(ctx as never, env);
				const id = settle(() => run('construct', name, ctx, env));
				objectIds.set(this, id);
				// no events reach the object until its Lua constructor has finished
				ctx.blockConcurrencyWhile(() => id).catch(ignoreRejection);
				released.register(this, id);
			}
		}
		defineMethods(LuaDurableObject, methods, async (instance, method, args) => run('invoke', await objectIds.get(instance), method, ...args));
		return LuaDurableObject;
	}

	return { handlers, defaultEntrypoint, entrypoint, durableObject };
}
