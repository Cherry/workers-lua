import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('router');
});

afterAll(async () => {
	await mf?.dispose();
});

function post(path: string, body: unknown, method = 'POST') {
	return mf.dispatchFetch(`http://localhost${path}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

describe('the router example', () => {
	it('answers the root route', async () => {
		const response = await mf.dispatchFetch('http://localhost/');
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('Hello from the Lua router!');
	});

	it('creates, reads, updates and deletes users', async () => {
		const created = await post('/users', { name: 'Ada' });
		expect(created.status).toBe(201);
		const user = await json<{ id: number; name: string; }>(created);
		expect(user.name).toBe('Ada');
		expect(created.headers.get('location')).toBe(`/users/${user.id}`);

		const read = await mf.dispatchFetch(`http://localhost/users/${user.id}`);
		expect(await read.json()).toEqual({ id: user.id, name: 'Ada' });

		const updated = await post(`/users/${user.id}`, { name: 'Ada Lovelace' }, 'PATCH');
		expect(await updated.json()).toEqual({ id: user.id, name: 'Ada Lovelace' });

		const deleted = await mf.dispatchFetch(`http://localhost/users/${user.id}`, { method: 'DELETE' });
		expect(deleted.status).toBe(204);
		const gone = await mf.dispatchFetch(`http://localhost/users/${user.id}`);
		expect(gone.status).toBe(404);
		expect(await gone.json()).toEqual({ error: `No user ${user.id}` });
	});

	it('pages through users with query parameters, keeping an empty page an array', async () => {
		const ids: number[] = [];
		for (const name of ['Grace', 'Linus', 'Margaret']) {
			const response = await post('/users', { name });
			const { id } = await json<{ id: number; }>(response);
			ids.push(id);
		}
		const page = await mf.dispatchFetch('http://localhost/users?limit=2&offset=1');
		const body = await json<{ users: { name: string; }[]; total: number; }>(page);
		expect(body.users.map(user => user.name)).toEqual(['Linus', 'Margaret']);
		expect(body.total).toBeGreaterThanOrEqual(3);

		const empty = await mf.dispatchFetch('http://localhost/users?offset=1000');
		expect(await empty.json()).toMatchObject({ users: [] });

		for (const id of ids) {
			const deleted = await mf.dispatchFetch(`http://localhost/users/${id}`, { method: 'DELETE' });
			expect(deleted.status).toBe(204);
		}
	});

	it('rejects bodies that are not JSON or lack a name', async () => {
		const invalid = await post('/users', 'not json');
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: 'The body must be JSON' });

		const unnamed = await post('/users', { name: '' });
		expect(unnamed.status).toBe(422);
		expect(await unnamed.json()).toEqual({ error: 'name must be a non-empty string' });
	});

	it('captures the rest of the path with a wildcard, decoded', async () => {
		const response = await mf.dispatchFetch('http://localhost/files/docs/read%20me.txt');
		expect(await response.json()).toEqual({ path: 'docs/read me.txt' });
	});

	it('guards /admin routes with middleware', async () => {
		const denied = await mf.dispatchFetch('http://localhost/admin/stats');
		expect(denied.status).toBe(401);
		expect(await denied.json()).toEqual({ error: 'Unauthorized' });

		const wrong = await mf.dispatchFetch('http://localhost/admin/stats', { headers: { authorization: 'Bearer nope' } });
		expect(wrong.status).toBe(401);
		await wrong.arrayBuffer();

		const allowed = await mf.dispatchFetch('http://localhost/admin/stats', { headers: { authorization: 'Bearer let-me-in' } });
		expect(allowed.status).toBe(200);
		expect(await allowed.json()).toEqual({ users: expect.any(Number) });
	});

	it('turns errors raised by a route into a JSON 500', async () => {
		const response = await mf.dispatchFetch('http://localhost/boom');
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: 'Internal Server Error' });
	});

	it('answers 405 for a known path with another method, and a JSON 404 for unknown paths', async () => {
		const wrongMethod = await mf.dispatchFetch('http://localhost/users', { method: 'PUT' });
		expect(wrongMethod.status).toBe(405);
		await wrongMethod.arrayBuffer();

		const missing = await mf.dispatchFetch('http://localhost/nowhere');
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: 'No route for GET /nowhere' });
	});

	it('answers HEAD requests from GET routes without a body', async () => {
		const response = await mf.dispatchFetch('http://localhost/', { method: 'HEAD' });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('');
	});
});
