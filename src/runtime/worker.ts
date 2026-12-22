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
 * is required, so its top level still runs in the Worker. The seed for string hashes should be random and kept private.
 */
export function snapshotRuntime(wasm: WebAssembly.Module, modules: Record<string, Uint8Array>, kernels: WebAssembly.Module | undefined, seed: number): Uint8Array {
	const vm = new LuaVM(wasm, { record: { seed }, kernels });
	for (const [name, module] of Object.entries(modules)) {
		vm.preload(name, module);
	}
	vm.record();
	loadRuntime(vm);
	return vm.snapshot();
}

/** A VM with the main module loaded, or loading while ready is pending. */
interface Running {
	vm: LuaVM;
	dispatch: Dispatch;
	ready?: Promise<unknown>;
}

/** A Durable Object's Lua instance: its id in the VM that made it, which means nothing to a VM that replaces that one. */
interface LuaObject {
	vm: LuaVM;
	id: Promise<unknown>;
}

export function createWorker(options: WorkerOptions): LuaWorker {
	let running: Running | undefined;

	// Starts Lua with the first request (starting it as the module loads measured slower in workerd), and again after a crash
	function boot(): Running {
		if (running && !running.vm.broken) {
			return running;
		}
		running = undefined;
		const vm = new LuaVM(options.wasm, { snapshot: options.snapshot, kernels: options.kernels });
		for (const [name, module] of Object.entries(options.modules ?? {})) {
			if (module instanceof Uint8Array || typeof module === 'string') {
				vm.preload(name, module);
			} else {
				vm.preload(name, module.source, module.path ? `@${module.path}` : `=${name}`);
			}
		}
		const booted: Running = { vm, dispatch: loadRuntime(vm) };
		vm.live();
		const init = booted.dispatch('init', options.main, options.imports);
		if (init instanceof Promise) {
			// a main module that failed while waiting is loaded again by the next request
			booted.ready = init.catch((error: unknown) => {
				if (running === booted) {
					running = undefined;
				}
				throw error;
			});
		}
		running = booted;
		return booted;
	}

	// Whether a VM is the one running: ids and state from a VM that crashed or failed to load are gone with it
	function current(vm: LuaVM): boolean {
		return running?.vm === vm && !vm.broken;
	}

	// Lua's result, or a promise of it when Lua waited: no promise for a call that didn't, which saves microtask turns
	function run(event: string, ...args: unknown[]): unknown {
		const { dispatch, ready } = boot();
		if (ready) {
			return ready.then(() => dispatch(event, ...args));
		}
		return dispatch(event, ...args);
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

	const released = finalizationRegistry<LuaObject>(({ vm, id }) => {
		id.then((value) => {
			// in another VM the id would be another object's
			if (current(vm)) {
				run('release', value);
			}
		}).catch(ignoreRejection);
	});
	const luaObjects = new WeakMap<object, LuaObject>();

	// The id of an instance's Lua object, which is made again (as after an eviction) once its VM has been replaced: the
	// same id in the new VM would be whichever object was made there first.
	async function luaObject(name: string, instance: Instance): Promise<unknown> {
		const known = luaObjects.get(instance);
		if (known && current(known.vm)) {
			return known.id;
		}
		const { vm } = boot();
		const made: LuaObject = { vm, id: settle(() => run('construct', name, instance.ctx, instance.env)) };
		luaObjects.set(instance, made);
		released.register(instance, made);
		return made.id;
	}

	function durableObject(name: string, Base: BaseClass, methods: readonly string[] = DURABLE_OBJECT_EVENTS): BaseClass {
		class LuaDurableObject extends Base implements Instance {
			// set by the base class
			declare ctx: unknown;
			declare env: unknown;

			constructor(ctx: DurableObjectState, env: never) {
				super(ctx as never, env);
				const id = luaObject(name, this);
				// no events reach the object until its Lua constructor has finished
				ctx.blockConcurrencyWhile(() => id).catch(ignoreRejection);
			}
		}
		defineMethods(LuaDurableObject, methods, async (instance, method, args) => run('invoke', await luaObject(name, instance), method, ...args));
		return LuaDurableObject;
	}

	return { handlers, defaultEntrypoint, entrypoint, durableObject };
}
