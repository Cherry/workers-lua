import fs from 'node:fs';
import path from 'node:path';

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { exampleDir, json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('d1');
	// as `wrangler d1 migrations apply --local` would
	const db = await mf.getD1Database('DB');
	const migrations = path.join(exampleDir('d1'), 'migrations');
	for (const file of fs.readdirSync(migrations).toSorted((first, second) => first.localeCompare(second))) {
		const sql = fs.readFileSync(path.join(migrations, file), 'utf8').replaceAll(/--.*$/gm, '');
		const statements = sql.split(';').map(statement => statement.trim()).filter(Boolean);
		await db.batch(statements.map(statement => db.prepare(statement)));
	}
});

afterAll(async () => {
	await mf?.dispose();
});

async function createPost(post: Record<string, unknown>) {
	const response = await mf.dispatchFetch('http://localhost/posts', { method: 'POST', body: JSON.stringify(post) });
	return { status: response.status, location: response.headers.get('location'), body: await response.json() };
}

describe('the d1 example', () => {
	it('creates a post with tags and reads it back', async () => {
		const created = await createPost({ slug: 'hello-lua', title: 'Hello, Lua', body: 'Lua on Workers', tags: ['lua', 'workers', 'lua'] });
		expect(created.status).toBe(201);
		expect(created.location).toBe('/posts/hello-lua');

		const response = await mf.dispatchFetch('http://localhost/posts/hello-lua');
		const post = await json<Record<string, unknown>>(response);
		expect(post).toMatchObject({ slug: 'hello-lua', title: 'Hello, Lua', body: 'Lua on Workers', tags: ['lua', 'workers'] });
		expect(post.created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
	});

	it('returns an empty tag list as an array', async () => {
		await createPost({ slug: 'untagged', title: 'Untagged', body: '...' });
		const response = await mf.dispatchFetch('http://localhost/posts/untagged');
		expect(await response.json()).toMatchObject({ tags: [] });
	});

	it('lists posts newest first, with a limit', async () => {
		await createPost({ slug: 'first', title: 'First', body: '1' });
		await createPost({ slug: 'second', title: 'Second', body: '2' });
		const response = await mf.dispatchFetch('http://localhost/posts?limit=2');
		const { posts } = await json<{ posts: { slug: string; title: string; }[]; }>(response);
		expect(posts.map(post => post.slug)).toEqual(['second', 'first']);
		expect(posts[0]).toEqual({ slug: 'second', title: 'Second', created_at: expect.any(String) });
	});

	it('answers 409 for a duplicate slug and 422 for a missing field', async () => {
		await createPost({ slug: 'taken', title: 'Taken', body: 'x' });
		const duplicate = await createPost({ slug: 'taken', title: 'Again', body: 'y' });
		expect(duplicate.status).toBe(409);
		expect(duplicate.body).toEqual({ error: 'A post with that slug already exists' });

		const incomplete = await createPost({ slug: 'no-body', title: 'No body' });
		expect(incomplete.status).toBe(422);
	});

	it('finds posts by tag with a join', async () => {
		await createPost({ slug: 'tagged-a', title: 'A', body: 'a', tags: ['shared'] });
		await createPost({ slug: 'tagged-b', title: 'B', body: 'b', tags: ['shared', 'other'] });
		const response = await mf.dispatchFetch('http://localhost/tags/shared');
		expect(await response.json()).toEqual({
			tag: 'shared',
			posts: [{ slug: 'tagged-a', title: 'A' }, { slug: 'tagged-b', title: 'B' }],
		});
	});

	it('deletes a post and its tags, and answers 404 after', async () => {
		await createPost({ slug: 'doomed', title: 'Doomed', body: 'x', tags: ['doomed-tag'] });
		const deleted = await mf.dispatchFetch('http://localhost/posts/doomed', { method: 'DELETE' });
		expect(deleted.status).toBe(204);
		const again = await mf.dispatchFetch('http://localhost/posts/doomed', { method: 'DELETE' });
		expect(again.status).toBe(404);
		await again.arrayBuffer();
		const tagged = await mf.dispatchFetch('http://localhost/tags/doomed-tag');
		expect(await tagged.json()).toEqual({ tag: 'doomed-tag', posts: [] });
	});

	it('counts posts and tags', async () => {
		const db = await mf.getD1Database('DB');
		const expected = await db.prepare('SELECT COUNT(*) AS count FROM posts').first<number>('count');
		const response = await mf.dispatchFetch('http://localhost/stats');
		expect(await response.json()).toMatchObject({ posts: expected, tags: expect.any(Number) });
	});

	it('answers 404 for a missing post', async () => {
		const response = await mf.dispatchFetch('http://localhost/posts/missing');
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: 'Post not found' });
	});
});
