// Generates LuaLS definitions of a Worker's env (and ctx.exports) from its wrangler config or cloudflare.config.ts.
import fs from 'node:fs';
import path from 'node:path';

import { findConfig, loadConfig, sections } from './config.js';

import type { BuildOptions } from './build.js';
import type { Binding, WranglerConfig } from './config.js';

// Bindings listed under these keys, each with a binding name
const LISTS = {
	kv_namespaces: 'KVNamespace',
	d1_databases: 'D1Database',
	r2_buckets: 'R2Bucket',
	services: 'Fetcher',
	analytics_engine_datasets: 'AnalyticsEngineDataset',
	vectorize: 'VectorizeIndex',
	hyperdrive: 'Hyperdrive',
	dispatch_namespaces: 'DispatchNamespace',
	mtls_certificates: 'Fetcher',
	secrets_store_secrets: 'SecretsStoreSecret',
	pipelines: 'Pipeline',
	oidc_tokens: 'OidcTokenBinding',
	workflows: 'Workflow',
} as const;

const FEDERATED_PROVIDERS: Record<string, string> = {
	aws: 'AwsCredentialBinding',
	gcp: 'GcpCredentialBinding',
	anthropic: 'AnthropicCredentialBinding',
	openai: 'OpenAiCredentialBinding',
};

// Bindings that are one object with a binding name
const SINGLES = {
	ai: 'Ai',
	assets: 'Fetcher',
	browser: 'Fetcher',
	images: 'ImagesBinding',
	version_metadata: 'WorkerVersionMetadata',
} as const;

// Keys that hold no binding named by a binding field, or are handled separately above
const NOT_BINDINGS = new Set(['vars', 'env', 'previews', 'federated_credentials', 'exports', 'secrets']);

const EXPORT_TYPES: Record<string, string> = {
	'durable-object': 'DurableObjectNamespace',
	'workflow': 'Workflow',
	'worker': 'Fetcher',
};

const IDENTIFIER = /^[A-Z_]\w*$/i;
// A string var is typed as its value, as wrangler types does, when it can be written as a LuaLS literal
const LITERAL = /^[^\n\r"\\]{0,100}$/;

function varType(value: unknown): string {
	if (typeof value === 'string') {
		return LITERAL.test(value) ? JSON.stringify(value) : 'string';
	}
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) ? 'integer' : 'number';
	}
	if (typeof value === 'boolean') {
		return 'boolean';
	}
	return 'table';
}

// The binding names and types of one section of the config
function sectionBindings(section: WranglerConfig): [string, string][] {
	const found: [string, string][] = [];
	for (const [key, type] of Object.entries(LISTS)) {
		for (const { binding } of section[key as keyof typeof LISTS] ?? []) {
			if (binding) {
				found.push([binding, type]);
			}
		}
	}
	for (const [key, type] of Object.entries(SINGLES)) {
		const binding = section[key as keyof typeof SINGLES]?.binding;
		if (binding) {
			found.push([binding, type]);
		}
	}
	for (const { binding, provider } of section.federated_credentials ?? []) {
		if (binding) {
			found.push([binding, (provider && FEDERATED_PROVIDERS[provider]) || 'JsObject']);
		}
	}
	for (const { name } of section.durable_objects?.bindings ?? []) {
		if (name) {
			found.push([name, 'DurableObjectNamespace']);
		}
	}
	for (const { binding } of section.queues?.producers ?? []) {
		if (binding) {
			found.push([binding, 'Queue']);
		}
	}
	for (const { name } of section.send_email ?? []) {
		if (name) {
			found.push([name, 'SendEmail']);
		}
	}
	for (const { name } of section.ratelimits ?? []) {
		if (name) {
			found.push([name, 'RateLimit']);
		}
	}
	for (const { name } of section.unsafe?.bindings ?? []) {
		if (name) {
			found.push([name, 'JsObject']);
		}
	}
	// wrangler gains kinds of binding faster than this file: one it doesn't know is still on env, as some JavaScript object
	for (const [key, value] of Object.entries(section)) {
		if (key in LISTS || key in SINGLES || NOT_BINDINGS.has(key)) {
			continue;
		}
		for (const entry of Array.isArray(value) ? value : [value]) {
			const binding = (entry as Binding | null)?.binding;
			if (typeof binding === 'string' && binding) {
				found.push([binding, 'JsObject']);
			}
		}
	}
	for (const [name, value] of Object.entries(section.vars ?? {})) {
		found.push([name, varType(value)]);
	}
	for (const name of section.secrets?.required ?? []) {
		found.push([name, 'string']);
	}
	return found;
}

function sectionExports(section: WranglerConfig): [string, string][] {
	const found: [string, string][] = [];
	for (const [name, exported] of Object.entries(section.exports ?? {})) {
		if (exported.type === 'durable-object' && exported.state && exported.state !== 'created' && exported.state !== 'expecting-transfer') {
			continue;
		}
		found.push([name, (exported.type && EXPORT_TYPES[exported.type]) || 'JsObject']);
	}
	return found;
}

/** The names a .dev.vars (or .env) file sets, which wrangler dev binds as secrets. */
export function secretNames(text: string): string[] {
	const names: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const name = /^\s*(?:export\s+)?([\w.-]+)\s*=/.exec(line)?.[1];
		if (name) {
			names.push(name);
		}
	}
	return names;
}

/** A LuaLS definition file of the Env class (and Exports, when declared): every binding of every environment. */
export function envTypes(config: WranglerConfig, secrets: string[] = [], source = 'the wrangler config'): string {
	const types = new Map<string, Set<string>>();
	const bindings = [...sections(config).flatMap(section => sectionBindings(section)), ...secrets.map(name => [name, 'string'] as const)];
	for (const [name, type] of bindings) {
		const set = types.get(name) ?? new Set();
		set.add(type);
		types.set(name, set);
	}
	const lines = [
		'---@meta _',
		`-- Generated by workers-lua from ${source}: the bindings a handler's env holds. Regenerated by each build.`,
		'',
		'---@class Env',
	];
	for (const [name, set] of types.entries().toArray().toSorted(([left], [right]) => left.localeCompare(right))) {
		const field = IDENTIFIER.test(name) ? name : `[${JSON.stringify(name)}]`;
		lines.push(`---@field ${field} ${set.values().toArray().join('|')}`);
	}
	const exported = new Map<string, Set<string>>();
	for (const [name, type] of sections(config).flatMap(section => sectionExports(section))) {
		const set = exported.get(name) ?? new Set();
		set.add(type);
		exported.set(name, set);
	}
	if (exported.size > 0) {
		lines.push('', '---@class Exports');
		for (const [name, set] of exported.entries().toArray().toSorted(([left], [right]) => left.localeCompare(right))) {
			const field = IDENTIFIER.test(name) ? name : `[${JSON.stringify(name)}]`;
			lines.push(`---@field ${field} ${set.values().toArray().join('|')}`);
		}
	}
	return `${lines.join('\n')}\n`;
}

/** Writes outDir/types/env.lua for the project in root, returning its path. */
export function writeEnvTypes(root: string, outDir: string, config: WranglerConfig, configFile?: string): string {
	const secretsFile = ['.dev.vars', '.env'].map(name => path.join(root, name)).find(file => fs.existsSync(file));
	const secrets = secretsFile ? secretNames(fs.readFileSync(secretsFile, 'utf8')) : [];
	const source = configFile ? path.basename(configFile) : undefined;
	const file = path.join(outDir, 'types', 'env.lua');
	const text = envTypes(config, secrets, source);
	if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	return file;
}

/** Writes the env's types without building, as the types command does. Returns the file written. */
export async function types(options: Pick<BuildOptions, 'root' | 'outDir' | 'config' | 'mode'> = {}): Promise<string> {
	const root = path.resolve(options.root ?? '.');
	const configFile = findConfig(root, options.config);
	const loaded = configFile ? await loadConfig(configFile, { root, mode: options.mode }) : undefined;
	return writeEnvTypes(root, path.resolve(root, options.outDir ?? 'build'), loaded?.config ?? {}, configFile);
}
