// The few WASI calls the Lua VM makes through wasi-libc: console output, clocks and random bytes. There is no file
// system, environment or process, so the rest report ENOSYS (or EBADF for file descriptors) and Lua sees an error.

const ESUCCESS = 0;
const EBADF = 8;
const ESPIPE = 70;
export const ENOSYS = 52;

const CLOCK_REALTIME = 0;
const FILETYPE_CHARACTER_DEVICE = 2;

export class ExitError extends Error {
	readonly code: number;
	constructor(code: number) {
		super(`Lua exited with code ${code}`);
		this.name = 'ExitError';
		this.code = code;
	}
}

export interface WasiOptions {
	/** Stops the clocks and repeats this as the random bytes, so VM snapshots made with the same seed are identical. */
	seed?: number;
}

export function createWasi(memory: () => WebAssembly.Memory, options: WasiOptions = {}): Record<string, (...args: never[]) => number> {
	const { seed } = options;
	const decoder = new TextDecoder();
	// partial lines of stdout and stderr, printed once complete
	const pending = ['', '', ''];

	function view(): DataView {
		return new DataView(memory().buffer);
	}

	function write(fd: number, text: string): void {
		const lines = (pending[fd] + text).split('\n');
		pending[fd] = lines.pop() ?? '';
		for (const line of lines) {
			if (fd === 1) {
				console.log(line);
			} else {
				console.error(line);
			}
		}
	}

	function zero(...ptrs: number[]): number {
		const data = view();
		for (const ptr of ptrs) {
			data.setUint32(ptr, 0, true);
		}
		return ESUCCESS;
	}

	return {
		fd_write(fd: number, iovs: number, iovsLen: number, nwritten: number): number {
			if (fd !== 1 && fd !== 2) {
				return EBADF;
			}
			const data = view();
			let total = 0;
			let text = '';
			for (let i = 0; i < iovsLen; i++) {
				const ptr = data.getUint32(iovs + (i * 8), true);
				const len = data.getUint32(iovs + (i * 8) + 4, true);
				text += decoder.decode(new Uint8Array(memory().buffer, ptr, len), { stream: true });
				total += len;
			}
			write(fd, text);
			data.setUint32(nwritten, total, true);
			return ESUCCESS;
		},
		fd_read(fd: number, _iovs: number, _iovsLen: number, nread: number): number {
			// stdin is always at its end
			return fd === 0 ? zero(nread) : EBADF;
		},
		fd_fdstat_get(fd: number, stat: number): number {
			if (fd > 2) {
				return EBADF;
			}
			new Uint8Array(memory().buffer, stat, 24).fill(0);
			view().setUint8(stat, FILETYPE_CHARACTER_DEVICE);
			return ESUCCESS;
		},
		fd_seek(): number {
			return ESPIPE;
		},
		fd_close(): number {
			return ESUCCESS;
		},
		fd_prestat_get(): number {
			// no preopened directories
			return EBADF;
		},
		clock_time_get(id: number, _precision: bigint, time: number): number {
			if (seed !== undefined) {
				view().setBigUint64(time, 0n, true);
				return ESUCCESS;
			}
			const ms = id === CLOCK_REALTIME ? Date.now() : performance.now();
			view().setBigUint64(time, BigInt(Math.round(ms * 1e6)), true);
			return ESUCCESS;
		},
		clock_res_get(_id: number, resolution: number): number {
			view().setBigUint64(resolution, 1_000_000n, true);
			return ESUCCESS;
		},
		random_get(ptr: number, len: number): number {
			const bytes = new Uint8Array(memory().buffer, ptr, len);
			if (seed !== undefined) {
				for (let i = 0; i < len; i++) {
					bytes[i] = seed >>> (8 * (i % 4));
				}
				return ESUCCESS;
			}
			// getRandomValues fills at most 64 KiB at a time
			for (let offset = 0; offset < len; offset += 65536) {
				crypto.getRandomValues(bytes.subarray(offset, offset + 65536));
			}
			return ESUCCESS;
		},
		environ_sizes_get(count: number, size: number): number {
			return zero(count, size);
		},
		environ_get(): number {
			return ESUCCESS;
		},
		args_sizes_get(count: number, size: number): number {
			return zero(count, size);
		},
		args_get(): number {
			return ESUCCESS;
		},
		proc_exit(code: number): never {
			throw new ExitError(code);
		},
	};
}
