import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('queue');
});

afterAll(async () => {
	await mf?.dispose();
});

async function result(id: string) {
	const response = await mf.dispatchFetch(`http://localhost/results/${id}`);
	return { status: response.status, body: await response.json() };
}

function waitForResult(id: string) {
	return vi.waitFor(async () => {
		const found = await result(id);
		expect(found.status).toBe(200);
		return found.body;
	}, { timeout: 15000, interval: 100 });
}

describe('the queue example', () => {
	it('queues a job that the consumer processes', async () => {
		expect(await result('single')).toEqual({ status: 404, body: { status: 'pending' } });
		const response = await mf.dispatchFetch('http://localhost/jobs', { method: 'POST', body: JSON.stringify({ id: 'single', text: 'hello' }) });
		expect(response.status).toBe(202);
		await response.arrayBuffer();
		expect(await waitForResult('single')).toEqual({ text: 'HELLO', attempts: 1 });
	});

	it('queues a batch of jobs', async () => {
		const jobs = ['one', 'two', 'three'].map((text) => {
			return { id: `batch-${text}`, text };
		});
		const response = await mf.dispatchFetch('http://localhost/jobs/batch', { method: 'POST', body: JSON.stringify(jobs) });
		expect(await response.json()).toEqual({ queued: 3 });
		for (const job of jobs) {
			expect(await waitForResult(job.id)).toEqual({ text: job.text.toUpperCase(), attempts: 1 });
		}
	});

	it('retries a job that fails until it succeeds', async () => {
		const response = await mf.dispatchFetch('http://localhost/jobs', { method: 'POST', body: JSON.stringify({ id: 'flaky', text: 'again', failTimes: 2 }) });
		await response.arrayBuffer();
		expect(await waitForResult('flaky')).toEqual({ text: 'AGAIN', attempts: 3 });
	});

	it('acknowledges good messages and retries only the bad ones in a batch', async () => {
		const worker = await mf.getWorker();
		const timestamp = new Date();
		const outcome = await worker.queue('lua-jobs', [
			{ id: 'good', timestamp, attempts: 1, body: { id: 'direct-good', text: 'fine' } },
			{ id: 'bad', timestamp, attempts: 1, body: { id: 'direct-bad' } },
		]);
		expect(outcome.outcome).toBe('ok');
		expect(outcome.explicitAcks).toEqual(['good']);
		expect(outcome.retryMessages.map(message => message.msgId)).toEqual(['bad']);
		expect(await result('direct-good')).toEqual({ status: 200, body: { text: 'FINE', attempts: 1 } });
	});
});
