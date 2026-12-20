import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { startExample } from './helpers.js';

import type { Miniflare, WebSocket } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('websocket');
});

afterAll(async () => {
	await mf?.dispose();
});

interface Client {
	socket: WebSocket;
	closed: Promise<{ code: number; reason: string; }>;
	/** The next message not yet taken, waiting for it if none has arrived. */
	next(): Promise<unknown>;
	/** Sends a message and waits for the next one to arrive. */
	ask(message: string | ArrayBuffer): Promise<unknown>;
}

async function connect(path: string): Promise<Client> {
	const response = await mf.dispatchFetch(`http://localhost${path}`, { headers: { upgrade: 'websocket' } });
	const socket = response.webSocket;
	if (!socket) {
		throw new Error(`expected a WebSocket, got ${response.status}`);
	}
	const unread: unknown[] = [];
	const readers: ((data: unknown) => void)[] = [];
	socket.addEventListener('message', (event) => {
		const reader = readers.shift();
		if (reader) {
			reader(event.data);
		} else {
			unread.push(event.data);
		}
	});
	const closed = new Promise<{ code: number; reason: string; }>((resolve) => {
		socket.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }));
	});
	socket.accept();
	function next(): Promise<unknown> {
		if (unread.length > 0) {
			return Promise.resolve(unread.shift());
		}
		return new Promise((resolve) => {
			readers.push(resolve);
		});
	}
	return {
		socket,
		closed,
		next,
		ask(message) {
			socket.send(message);
			return next();
		},
	};
}

// /ws greets each connection first, so the next message is the answer to what the test sends
async function connectEcho(): Promise<Client> {
	const client = await connect('/ws');
	expect(await client.next()).toBe('welcome');
	return client;
}

describe('the websocket example', () => {
	it('greets a new connection and echoes text', async () => {
		const client = await connectEcho();
		expect(await client.ask('hello')).toBe('echo: hello');
		expect(await client.ask('héllo wörld')).toBe('echo: héllo wörld');
		client.socket.close(1000);
	});

	it('answers JSON commands, and echoes JSON it does not understand', async () => {
		const client = await connectEcho();
		const reply = await client.ask(JSON.stringify({ op: 'add', numbers: [1, 2, 3.5] }));
		expect(JSON.parse(reply as string)).toEqual({ op: 'add', result: 6.5 });
		expect(await client.ask('{"op":"multiply"}')).toBe('echo: {"op":"multiply"}');
		client.socket.close(1000);
	});

	it('reverses binary frames byte for byte', async () => {
		const client = await connectEcho();
		const bytes = new Uint8Array([0, 1, 2, 200, 255]);
		const reply = await client.ask(bytes.buffer);
		expect(new Uint8Array(reply as ArrayBuffer)).toEqual(new Uint8Array([255, 200, 2, 1, 0]));
		client.socket.close(1000);
	});

	it('closes the connection with a code and reason when asked', async () => {
		const client = await connectEcho();
		client.socket.send('close');
		expect(await client.closed).toEqual({ code: 4000, reason: 'closed on request' });
	});

	it('sends messages on a timer after the response, then closes', async () => {
		const client = await connect('/ticks?count=3&interval=20');
		expect([await client.next(), await client.next(), await client.next()]).toEqual(['tick 1', 'tick 2', 'tick 3']);
		expect(await client.closed).toEqual({ code: 1000, reason: 'done' });
	});

	it('answers 426 to a request without an upgrade', async () => {
		const response = await mf.dispatchFetch('http://localhost/ws');
		expect(response.status).toBe(426);
		expect(await response.text()).toBe('Expected a WebSocket upgrade');
	});
});
