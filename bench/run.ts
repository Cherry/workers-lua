// Benchmarks the dry-run bundles in bench/out: upload size, cold start and request latency in workerd.
// A driver Worker calls each app through a service binding, so timings leave out the hop from Node to workerd.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const OUT = path.resolve(import.meta.dirname, 'out');
const COLD_SAMPLES = 10;

interface Endpoint {
	name: string;
	path: string;
	method?: string;
	body?: string;
	requests: number;
}

const ENDPOINTS: Endpoint[] = [
	{ name: 'hello', path: '/', requests: 2000 },
	{ name: 'json', path: '/json/bench', requests: 2000 },
	{ name: 'echo', path: '/echo', method: 'POST', body: JSON.stringify({ name: 'bench', items: Array.from({ length: 100 }, (_, index) => index) }), requests: 2000 },
	{ name: 'kv', path: '/kv', requests: 1000 },
	{ name: 'strings', path: '/strings', requests: 500 },
	{ name: 'fib(25)', path: '/fib/25', requests: 200 },
];

// Times batches of sequential requests to the app after a warm-up; workerd's clock has 1 ms steps and moves only
// across I/O, so only a batch's total is meaningful
const ROUNDS = 3;
const DRIVER = `
export default {
	async fetch(request, env) {
		const { path, method, body, requests } = await request.json();
		const make = () => new Request('https://bench.local' + path, body ? { method, body, headers: { 'content-type': 'application/json' } } : { method });
		const call = async () => {
			const response = await env.APP.fetch(make());
			await response.arrayBuffer();
			if (!response.ok) {
				throw new Error(path + ' answered ' + response.status);
			}
		};
		for (let i = 0; i < Math.min(50, requests); i++) {
			await call();
		}
		const rounds = [];
		for (let round = 0; round < ${ROUNDS}; round++) {
			const start = performance.now();
			for (let i = 0; i < requests; i++) {
				await call();
			}
			rounds.push((performance.now() - start) / requests);
		}
		return Response.json(rounds);
	},
};`;

// The upload's modules, the entry script first, as wrangler's default rules type them
const MODULE_TYPES: [RegExp, string][] = [[/\.m?js$/, 'ESModule'], [/\.wasm$/, 'CompiledWasm'], [/\.bin$/, 'Data']];

function uploadFiles(dir: string): string[] {
	return fs.readdirSync(dir).filter(file => MODULE_TYPES.some(([pattern]) => pattern.test(file)));
}

function modules(dir: string) {
	return MODULE_TYPES.flatMap(([pattern, type]) => uploadFiles(dir).filter(file => pattern.test(file)).map((file) => {
		return { type, path: path.join(dir, file) };
	}));
}

function sizes(dir: string): { raw: number; gzip: number; wasm: number; } {
	let raw = 0;
	let gzip = 0;
	let wasm = 0;
	for (const file of uploadFiles(dir)) {
		const bytes = fs.readFileSync(path.join(dir, file));
		raw += bytes.length;
		gzip += gzipSync(bytes, { level: 9 }).length;
		if (file.endsWith('.wasm')) {
			wasm += bytes.length;
		}
	}
	return { raw, gzip, wasm };
}

function create(dir: string, driver: boolean): Miniflare {
	const app = { name: 'app', modulesRoot: dir, modules: modules(dir), compatibilityDate: '2026-12-01', kvNamespaces: ['KV'] };
	if (!driver) {
		return new Miniflare(convertV4MiniflareOptions(app as Parameters<typeof convertV4MiniflareOptions>[0]));
	}
	const driverWorker = { name: 'driver', modules: true, script: DRIVER, compatibilityDate: '2026-12-01', serviceBindings: { APP: 'app' } };
	return new Miniflare(convertV4MiniflareOptions({ workers: [driverWorker, app] } as Parameters<typeof convertV4MiniflareOptions>[0]));
}

function median(values: number[]): number {
	const sorted = values.toSorted((left, right) => left - right);
	return sorted[Math.floor(sorted.length / 2)] ?? NaN;
}

// A fresh workerd instance: the time to start it (workerd itself, then evaluating the app's modules) and then to
// answer the first request
async function coldStart(dir: string): Promise<{ startup: number; first: number; }> {
	const created = performance.now();
	const mf = create(dir, false);
	await mf.ready;
	const start = performance.now();
	const response = await mf.dispatchFetch('https://bench.local/');
	await response.arrayBuffer();
	const first = performance.now() - start;
	await mf.dispose();
	return { startup: start - created, first };
}

// The best mean time per request, in milliseconds, of each endpoint
async function latency(dir: string): Promise<Record<string, number>> {
	const mf = create(dir, true);
	await mf.ready;
	const kv = await mf.getKVNamespace('KV', 'app');
	await kv.put('greeting', 'hi from kv');
	const results: Record<string, number> = {};
	for (const endpoint of ENDPOINTS) {
		const response = await mf.dispatchFetch('https://driver.local/', {
			method: 'POST',
			body: JSON.stringify({ method: 'GET', ...endpoint }),
		});
		if (!response.ok) {
			throw new Error(`${endpoint.name}: ${await response.text()}`);
		}
		results[endpoint.name] = Math.min(...(await response.json() as number[]));
	}
	await mf.dispose();
	return results;
}

const apps = process.argv.slice(2).length > 0 ? process.argv.slice(2) : fs.readdirSync(OUT);
const cold = new Map(apps.map(app => [app, { startup: [] as number[], first: [] as number[] }]));
const timings = new Map<string, Record<string, number>>();

// apps take turns in each round, so a change in the machine's load doesn't fall on one app
for (let round = 0; round < COLD_SAMPLES; round++) {
	for (const app of apps) {
		const sample = await coldStart(path.join(OUT, app));
		cold.get(app)?.startup.push(sample.startup);
		cold.get(app)?.first.push(sample.first);
	}
}
for (let round = 0; round < 2; round++) {
	for (const app of apps) {
		const result = await latency(path.join(OUT, app));
		const best = timings.get(app) ?? result;
		for (const [name, mean] of Object.entries(result)) {
			best[name] = Math.min(best[name] ?? mean, mean);
		}
		timings.set(app, best);
	}
}

const report: Record<string, unknown> = {};
const rows = [
	`| | ${apps.join(' | ')} |`,
	`|---|${apps.map(() => '---:').join('|')}|`,
];
const row = (label: string, values: string[]) => {
	rows.push(`| ${label} | ${values.join(' | ')} |`);
};
const results = apps.map((app) => {
	const samples = cold.get(app) ?? { startup: [], first: [] };
	const result = { size: sizes(path.join(OUT, app)), startup: median(samples.startup), first: median(samples.first), timings: timings.get(app) ?? {} };
	report[app] = result;
	return result;
});
row('upload (KiB)', results.map(result => (result.size.raw / 1024).toFixed(1)));
row('upload gzip (KiB)', results.map(result => (result.size.gzip / 1024).toFixed(1)));
row('startup (ms)', results.map(result => result.startup.toFixed(0)));
row('first request (ms)', results.map(result => result.first.toFixed(1)));
for (const { name } of ENDPOINTS) {
	row(`${name} (µs)`, results.map(result => ((result.timings[name] ?? NaN) * 1000).toFixed(0)));
}
console.log(rows.join('\n'));
fs.writeFileSync(path.join(import.meta.dirname, 'results.json'), `${JSON.stringify(report, null, '\t')}\n`);
