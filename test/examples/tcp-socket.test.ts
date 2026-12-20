import net from 'node:net';

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;
let echo: net.Server;
let workerPort: number;

function listen(server: net.Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
	});
}

// A port nothing is listening on, for the Worker's connect handler
async function freePort(): Promise<number> {
	const server = net.createServer();
	const port = await listen(server);
	await new Promise((resolve) => {
		server.close(resolve);
	});
	return port;
}

beforeAll(async () => {
	// echoes everything back, and ends its side once the client ends theirs
	echo = net.createServer({ allowHalfOpen: true }, (socket) => {
		// workerd resets connections it no longer needs when it shuts down
		socket.on('error', () => {});
		socket.pipe(socket);
	});
	const echoPort = await listen(echo);
	workerPort = await freePort();
	mf = await startExample('tcp-socket', {
		bindings: { ECHO_HOST: '127.0.0.1', ECHO_PORT: String(echoPort) },
		connectHandlers: [{ protocol: 'tcp', port: workerPort, address: '127.0.0.1' }],
	});
});

afterAll(async () => {
	await mf?.dispose();
	echo?.close();
});

// Talks to the Worker's connect handler: sends lines, and collects everything until the Worker closes
function talk(lines: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(workerPort, '127.0.0.1');
		let received = '';
		socket.setEncoding('utf8');
		socket.on('data', (data: string) => {
			received += data;
		});
		socket.on('end', () => resolve(received));
		socket.on('error', reject);
		socket.write(lines.join('\n') + '\n');
	});
}

describe('the tcp-socket example', () => {
	it('streams a body through a TCP connection and back', async () => {
		const response = await mf.dispatchFetch('http://localhost/echo', { method: 'POST', body: 'Hello over TCP' });
		expect(await response.text()).toBe('Hello over TCP');
	});

	it('keeps binary data intact', async () => {
		const bytes = new Uint8Array(100000).map((_, i) => i % 256);
		const response = await mf.dispatchFetch('http://localhost/echo', { method: 'POST', body: bytes });
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it('sends a line and reads the reply', async () => {
		const response = await mf.dispatchFetch('http://localhost/ping?message=hello');
		expect(await response.json()).toEqual({ line: 'hello', remote: expect.any(String) });
	});

	it('answers TCP connections to the Worker', async () => {
		expect(await talk(['hello', 'lua on workers', 'QUIT', 'ignored'])).toBe('HELLO\nLUA ON WORKERS\nBYE\n');
	});
});
