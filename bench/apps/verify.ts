// Checks each wrangler dry-run bundle in bench/out against the benchmark endpoints, in workerd via Miniflare.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import type { RequestInit } from 'miniflare';

const OUT = path.resolve(import.meta.dirname, '../out');
const TEXT = 'text/plain;charset=UTF-8';

interface Check {
	name: string;
	path: string;
	init?: RequestInit;
	status: number;
	body: string;
	contentType?: string;
}

const checks: Check[] = [
	{ name: 'root', path: '/', status: 200, body: 'Hello World!', contentType: TEXT },
	{
		name: 'json',
		path: '/json/bench',
		status: 200,
		body: '{"greeting":"Hello, bench!","items":[1,2,3]}',
		contentType: 'application/json',
	},
	{
		name: 'echo',
		path: '/echo',
		init: {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"name":"bench","items":[1,2,3,4,5]}',
		},
		status: 200,
		body: '{"name":"bench","count":5,"sum":15}',
		contentType: 'application/json',
	},
	{ name: 'fib', path: '/fib/20', status: 200, body: '6765' },
	// 10000 × "item-" (50000) + 38890 digits + 9999 commas.
	{ name: 'strings', path: '/strings', status: 200, body: '98889' },
	{ name: 'kv', path: '/kv', status: 200, body: 'hi from kv' },
	{ name: 'not found', path: '/nope', status: 404, body: 'Not Found' },
];

// JSON bodies are compared as values, since key order means nothing in JSON and Lua tables have none
function sameBody(body: string, check: Check): boolean {
	if (check.contentType !== 'application/json') {
		return body === check.body;
	}
	try {
		return isDeepStrictEqual(JSON.parse(body), JSON.parse(check.body));
	} catch {
		return false;
	}
}

function modulesFor(dir: string) {
	const files = readdirSync(dir).filter(file => /\.(?:m?js|wasm|bin)$/.test(file));
	const scripts = files.filter(file => /\.m?js$/.test(file));
	const [script] = scripts;
	if (scripts.length !== 1 || !script) {
		throw new Error(`${dir}: expected one entry script, found ${scripts.join(', ')}`);
	}
	return [
		{ type: 'ESModule', path: path.join(dir, script) },
		...files.filter(file => !scripts.includes(file)).map((file) => {
			return { type: file.endsWith('.wasm') ? 'CompiledWasm' : 'Data', path: path.join(dir, file) };
		}),
	];
}

async function verify(app: string): Promise<boolean> {
	const dir = path.join(OUT, app);
	const mf = new Miniflare(
		convertV4MiniflareOptions({
			modulesRoot: dir,
			modules: modulesFor(dir),
			compatibilityDate: '2026-12-01',
			kvNamespaces: ['KV'],
		} as Parameters<typeof convertV4MiniflareOptions>[0]),
	);
	let ok = true;
	const report = (pass: boolean, name: string, detail = '') => {
		ok &&= pass;
		console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
	};
	try {
		await mf.ready;
		const missing = await mf.dispatchFetch('http://bench.local/kv');
		const missingBody = await missing.text();
		report(missing.status === 200 && missingBody === 'missing', 'kv (absent)', `${missing.status} ${JSON.stringify(missingBody)}`);

		const kv = await mf.getKVNamespace('KV');
		await kv.put('greeting', 'hi from kv');

		for (const check of checks) {
			const res = await mf.dispatchFetch(`https://bench.local${check.path}`, check.init);
			const body = await res.text();
			const type = res.headers.get('content-type') ?? '';
			const problems: string[] = [];
			if (res.status !== check.status) {
				problems.push(`status ${res.status}`);
			}
			if (!sameBody(body, check)) {
				problems.push(`body ${JSON.stringify(body)}`);
			}
			if (check.contentType === TEXT && type !== TEXT) {
				problems.push(`content-type ${JSON.stringify(type)}`);
			}
			if (check.contentType && check.contentType !== TEXT && !type.startsWith(check.contentType)) {
				problems.push(`content-type ${JSON.stringify(type)}`);
			}
			report(problems.length === 0, check.name, problems.join(', ') || `${JSON.stringify(type)}`);
		}
	} catch (error) {
		report(false, 'startup', String(error));
	} finally {
		await mf.dispose();
	}
	return ok;
}

const apps = process.argv.slice(2).length > 0 ? process.argv.slice(2) : readdirSync(OUT);
let failed = 0;
for (const app of apps) {
	console.log(app);
	if (!(await verify(app))) {
		failed++;
	}
}
console.log(failed ? `${failed} app(s) failed` : 'all apps passed');
process.exitCode = failed ? 1 : 0;
