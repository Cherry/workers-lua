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
	mf = await startExample('email');
});

afterAll(async () => {
	await mf?.dispose();
});

interface Delivery {
	outcome: string;
	rejectReason?: string;
	forwards: { recipient: string; }[];
	replies: { sender: string; raw: string; }[];
}

// Delivers a message to the email handler, as Email Routing would
async function receive(from: string, subject: string, body = 'Hello!') {
	const raw = [
		`From: Sender <${from}>`,
		'To: support@example.com',
		`Subject: ${subject}`,
		`Message-ID: <${crypto.randomUUID()}@example.com>`,
		'Content-Type: text/plain; charset=utf-8',
		'',
		body,
		'',
	].join('\r\n');
	const url = `http://localhost/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=support@example.com&format=json`;
	const response = await mf.dispatchFetch(url, { method: 'POST', body: raw });
	return json<Delivery>(response);
}

async function send(message: Record<string, unknown>) {
	const response = await mf.dispatchFetch('http://localhost/send', { method: 'POST', body: JSON.stringify(message) });
	return { status: response.status, body: await json<Record<string, unknown>>(response) };
}

describe('the email example', () => {
	it('forwards incoming mail', async () => {
		const delivery = await receive('ada@example.com', 'Hello');
		expect(delivery.outcome).toBe('ok');
		expect(delivery.forwards).toMatchObject([{ recipient: 'inbox@example.com' }]);
		expect(delivery.replies).toEqual([]);
	});

	it('replies to support requests before forwarding them', async () => {
		const delivery = await receive('grace@example.com', '[Support] My Worker is too fast');
		expect(delivery.outcome).toBe('ok');
		expect(delivery.replies).toHaveLength(1);
		const [reply] = delivery.replies;
		expect(reply?.sender).toBe('support@example.com');
		expect(reply?.raw).toContain('Subject: Re: [Support] My Worker is too fast');
		expect(reply?.raw).toContain('Thanks for writing in.');
		expect(delivery.forwards).toMatchObject([{ recipient: 'inbox@example.com' }]);
	});

	it('rejects mail from a blocked domain', async () => {
		const delivery = await receive('someone@spam.example', 'Buy now');
		expect(delivery).toMatchObject({ rejectReason: 'Mail from your domain is not accepted', forwards: [] });
	});

	it('rejects messages that are too large', async () => {
		const delivery = await receive('ada@example.com', 'Big', 'x'.repeat(1024 * 1024));
		expect(delivery).toMatchObject({ rejectReason: 'Messages over 1 MiB are not accepted', forwards: [] });
	});

	it('sends mail through the send_email binding', async () => {
		const sent = await send({ to: 'ada@example.com', subject: 'Welcome', text: 'Hi Ada', html: '<p>Hi Ada</p>' });
		expect(sent.status).toBe(202);
		expect(sent.body.messageId).toEqual(expect.any(String));
	});

	it('refuses recipients the binding does not allow, and incomplete requests', async () => {
		const refused = await send({ to: 'mallory@example.com', subject: 'Hi' });
		expect(refused.status).toBe(400);
		expect(refused.body.error).toMatch(/mallory@example\.com/);

		const incomplete = await send({ to: 'ada@example.com' });
		expect(incomplete.status).toBe(422);
	});
});
