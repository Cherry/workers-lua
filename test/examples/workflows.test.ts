import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

interface Status {
	status: string;
	output?: object | null;
}

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('workflows');
});

afterAll(async () => {
	await mf?.dispose();
});

async function order(items: { price: number; quantity: number; }[]): Promise<string> {
	const response = await mf.dispatchFetch('http://localhost/orders', { method: 'POST', body: JSON.stringify({ items }) });
	expect(response.status).toBe(202);
	const { id } = await json<{ id: string; }>(response);
	return id;
}

async function status(id: string): Promise<Status> {
	return json<Status>(await mf.dispatchFetch(`http://localhost/orders/${id}`));
}

function waitFor(id: string, expected: Status) {
	return vi.waitFor(async () => {
		expect(await status(id)).toMatchObject(expected);
	}, { timeout: 15000, interval: 100 });
}

describe('the workflows example', () => {
	it('prices and charges a small order without an approval', async () => {
		const id = await order([{ price: 20, quantity: 2 }, { price: 5, quantity: 1 }]);
		await waitFor(id, { status: 'complete', output: { total: 45, receipt: `receipt-${id}` } });
		const { output } = await status(id);
		expect(output).not.toHaveProperty('approvedBy');
	});

	it('finishes a large order with the approval it waited for', async () => {
		const id = await order([{ price: 80, quantity: 2 }]);
		const response = await mf.dispatchFetch(`http://localhost/orders/${id}/approve`, { method: 'POST', body: 'ada' });
		expect(response.status).toBe(202);
		await waitFor(id, { status: 'complete', output: { total: 160, approvedBy: 'ada', receipt: `receipt-${id}` } });
	});

	it('answers 404 for an order that was never made', async () => {
		const response = await mf.dispatchFetch('http://localhost/orders/nope');
		expect(response.status).toBe(404);
		await response.arrayBuffer();
	});
});
