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
let health: 'up' | 'down' = 'up';

function statusPage(): Response {
	return new Response(health, { status: health === 'up' ? 200 : 503 });
}

beforeAll(async () => {
	mf = await startExample('scheduled', { outboundService: statusPage });
});

afterAll(async () => {
	await mf?.dispose();
});

async function trigger(cron: string, time: number) {
	const response = await mf.dispatchFetch(`http://localhost/cdn-cgi/local/scheduled?cron=${encodeURIComponent(cron)}&time=${time}&format=json`);
	return { status: response.status, body: await json<{ outcome: string; }>(response) };
}

async function checks() {
	const response = await mf.dispatchFetch('http://localhost/');
	const body = await json<{ checks: { at: number; up: boolean; status: number | null; }[]; }>(response);
	return body.checks;
}

const hour = 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 19, 12);

describe('the scheduled example', () => {
	it('records an uptime check on the five-minute schedule, newest first', async () => {
		expect(await checks()).toEqual([]);
		health = 'up';
		expect(await trigger('*/5 * * * *', now - (30 * hour))).toEqual({ status: 200, body: expect.objectContaining({ outcome: 'ok' }) });
		health = 'down';
		await trigger('*/5 * * * *', now - hour);
		await trigger('*/5 * * * *', now);

		const recorded = await checks();
		expect(recorded.map(({ at, up, status }) => {
			return { at, up, status };
		})).toEqual([
			{ at: now, up: false, status: 503 },
			{ at: now - hour, up: false, status: 503 },
			{ at: now - (30 * hour), up: true, status: 200 },
		]);
	});

	it('prunes checks older than a day on the daily schedule', async () => {
		expect(await trigger('0 3 * * *', now)).toMatchObject({ status: 200 });
		const remaining = await checks();
		expect(remaining.map(check => check.at)).toEqual([now, now - hour]);
	});

	it('fails a run for a schedule it has no job for', async () => {
		expect(await trigger('0 0 1 1 *', now)).toEqual({ status: 500, body: expect.objectContaining({ outcome: 'exception' }) });
	});
});
