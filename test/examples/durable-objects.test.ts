import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { json, startExample } from './helpers.js';

import type { Miniflare, WebSocket } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('durable-objects');
});

afterAll(async () => {
	await mf?.dispose();
});

interface Client {
	socket: WebSocket;
	received: unknown[];
	/** Waits for a message matching expected, past the ones already checked. */
	next(expected: Record<string, unknown> | string): Promise<void>;
}

function matches(message: unknown, expected: Record<string, unknown> | string): boolean {
	if (typeof expected === 'string') {
		return message === expected;
	}
	return expect.objectContaining(expected).asymmetricMatch(message);
}

async function connect(room: string, name: string): Promise<Client> {
	const response = await mf.dispatchFetch(`http://localhost/rooms/${room}/ws?name=${name}`, { headers: { upgrade: 'websocket' } });
	const socket = response.webSocket;
	if (!socket) {
		throw new Error(`expected a WebSocket, got ${response.status}`);
	}
	socket.accept();
	const received: unknown[] = [];
	socket.addEventListener('message', (event) => {
		const data = event.data as string;
		received.push(data === 'pong' ? data : JSON.parse(data));
	});
	let checked = 0;
	return {
		socket,
		received,
		next: expected => vi.waitFor(() => {
			const index = received.slice(checked).findIndex(message => matches(message, expected));
			expect(index, `waiting for ${JSON.stringify(expected)} in ${JSON.stringify(received)}`).toBeGreaterThanOrEqual(0);
			checked += index + 1;
		}, { timeout: 5000, interval: 20 }),
	};
}

async function history(room: string) {
	const response = await mf.dispatchFetch(`http://localhost/rooms/${room}/messages`);
	const { messages } = await json<{ messages: { author: string; text: string; }[]; }>(response);
	return messages;
}

async function post(room: string, message: Record<string, unknown>) {
	const response = await mf.dispatchFetch(`http://localhost/rooms/${room}/messages`, { method: 'POST', body: JSON.stringify(message) });
	return { status: response.status, body: await response.json() };
}

describe('the durable-objects example', () => {
	it('broadcasts messages to everyone in the room and stores them', async () => {
		const ada = await connect('lobby', 'ada');
		await ada.next({ type: 'joined', name: 'ada' });
		const grace = await connect('lobby', 'grace');
		await ada.next({ type: 'joined', name: 'grace' });

		ada.socket.send('hello');
		await ada.next({ type: 'message', author: 'ada', text: 'hello' });
		await grace.next({ type: 'message', author: 'ada', text: 'hello' });

		grace.socket.close(1000, 'bye');
		await ada.next({ type: 'left', name: 'grace' });

		expect(await history('lobby')).toEqual([{ author: 'ada', text: 'hello', sent_at: expect.any(Number) }]);
		ada.socket.close(1000);
	});

	it('answers pings without involving the object', async () => {
		const client = await connect('pings', 'ada');
		client.socket.send('ping');
		await client.next('pong');
		expect(await history('pings')).toEqual([]);
		client.socket.close(1000);
	});

	it('keeps each room separate', async () => {
		const posted = await post('a', { author: 'ada', text: 'in a' });
		expect(posted.status).toBe(201);
		expect(posted.body).toMatchObject({ type: 'message', author: 'ada', text: 'in a' });
		expect(await history('a')).toEqual([{ author: 'ada', text: 'in a', sent_at: expect.any(Number) }]);
		expect(await history('b')).toEqual([]);
	});

	it('sends messages posted over HTTP to connected sockets', async () => {
		const client = await connect('mixed', 'ada');
		await post('mixed', { author: 'bot', text: 'beep' });
		await client.next({ type: 'message', author: 'bot', text: 'beep' });
		client.socket.close(1000);
	});

	it('returns the newest messages up to a limit, oldest first', async () => {
		for (const text of ['1', '2', '3', '4']) {
			await post('paged', { author: 'ada', text });
		}
		const response = await mf.dispatchFetch('http://localhost/rooms/paged/messages?limit=2');
		const { messages } = await json<{ messages: { text: string; }[]; }>(response);
		expect(messages.map(message => message.text)).toEqual(['3', '4']);
	});

	it('clears a room when its alarm fires', async () => {
		const client = await connect('expiring', 'ada');
		await post('expiring', { author: 'ada', text: 'soon gone' });
		const response = await mf.dispatchFetch('http://localhost/rooms/expiring/expire?seconds=0.2', { method: 'POST' });
		expect(response.status).toBe(202);
		const { expiresAt } = await json<{ expiresAt: number; }>(response);
		expect(expiresAt).toBeGreaterThan(Date.now() - 1000);
		await client.next({ type: 'cleared' });
		expect(await history('expiring')).toEqual([]);
		client.socket.close(1000);
	});

	it('rejects a message without an author, and a plain request to the WebSocket route', async () => {
		const invalid = await post('x', { text: 'who?' });
		expect(invalid.status).toBe(422);
		const plain = await mf.dispatchFetch('http://localhost/rooms/x/ws');
		expect(plain.status).toBe(426);
		await plain.arrayBuffer();
	});
});
