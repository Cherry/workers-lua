// Runs inside workerd beside the Worker, with @cloudflare/vitest-plugin: exports.default is the Lua Worker, and env holds
// the bindings from wrangler.jsonc
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('notes', () => {
	it('stores a note with its author', async () => {
		const put = await exports.default.fetch('http://localhost/notes/hello', { method: 'PUT', body: 'Hello from KV', headers: { 'x-author': 'ada' } });
		expect(put.status).toBe(204);

		const response = await exports.default.fetch('http://localhost/notes/hello');
		expect(await response.text()).toBe('Hello from KV');
		expect(response.headers.get('x-author')).toBe('ada');
	});

	it('reads a note written to the binding', async () => {
		await env.NOTES.put('seeded', 'written by the test');
		const response = await exports.default.fetch('http://localhost/notes/seeded/raw');
		// the raw route streams octet-stream bytes
		expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('written by the test');
	});

	it('answers 404 for a missing note', async () => {
		const response = await exports.default.fetch('http://localhost/notes/missing');
		expect(response.status).toBe(404);
	});
});
