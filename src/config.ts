// Reads the parts of a wrangler config or cloudflare.config.ts that workers-lua uses: the classes it exports, and the
// bindings it types.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';

export interface Binding {
	binding?: string;
}

interface Named {
	name?: string;
}

export interface ExportConfig {
	type?: string;
	state?: string;
}

export interface WranglerConfig {
	name?: string;
	durable_objects?: { bindings?: (Named & { class_name?: string; script_name?: string; })[]; };
	workflows?: (Binding & { class_name?: string; script_name?: string; })[];
	exports?: Record<string, ExportConfig>;
	secrets?: { required?: string[]; };
	migrations?: {
		new_classes?: string[];
		new_sqlite_classes?: string[];
		renamed_classes?: { from?: string; to?: string; }[];
		deleted_classes?: string[];
	}[];
	vars?: Record<string, unknown>;
	kv_namespaces?: Binding[];
	d1_databases?: Binding[];
	r2_buckets?: Binding[];
	queues?: { producers?: Binding[]; };
	services?: Binding[];
	analytics_engine_datasets?: Binding[];
	vectorize?: Binding[];
	hyperdrive?: Binding[];
	dispatch_namespaces?: Binding[];
	mtls_certificates?: Binding[];
	secrets_store_secrets?: Binding[];
	pipelines?: Binding[];
	oidc_tokens?: Binding[];
	federated_credentials?: (Binding & { provider?: string; })[];
	send_email?: Named[];
	ratelimits?: Named[];
	ai?: Binding;
	assets?: Binding;
	browser?: Binding;
	images?: Binding;
	version_metadata?: Binding;
	unsafe?: { bindings?: Named[]; };
	env?: Record<string, WranglerConfig>;
	previews?: WranglerConfig;
	// every other key wrangler accepts, some of them kinds of binding this file has no name for
	[key: string]: unknown;
}

/** The parts of @cloudflare/config's parsed output used by workers-lua test. */
export interface ParsedCloudflareWorker {
	name: string;
	compatibilityDate?: string;
	compatibilityFlags?: string[];
	env?: Record<string, Record<string, unknown>>;
	exports?: Record<string, Record<string, unknown>>;
	[key: string]: unknown;
}

export interface ParsedCloudflareConfig {
	worker?: ParsedCloudflareWorker;
	[key: string]: unknown;
}

export interface LoadedConfig {
	file: string;
	format: 'cf' | 'wrangler';
	config: WranglerConfig;
	/** The parsed @cloudflare/config object, when format is 'cf'. */
	parsed?: ParsedCloudflareConfig;
}

interface CloudflareConfigModule {
	loadAndParseConfig(configPath: string, ctx: { isPreview: boolean; mode?: string; }): Promise<{ config: ParsedCloudflareConfig; }>;
	convertToWranglerConfig(config: ParsedCloudflareConfig): WranglerConfig;
}

const CONFIG_FILES = ['cloudflare.config.ts', 'wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];

/** Whether file is a TypeScript/JavaScript cf config (such as cloudflare.config.ts). */
export function isCloudflareConfig(file: string): boolean {
	return /\.(?:[cm]?ts|[cm]?js)$/.test(file);
}

/** The config file: the one named, relative to root, or the first of cloudflare.config.ts and wrangler.* that exists. */
export function findConfig(root: string, file?: string): string | undefined {
	if (file) {
		return path.resolve(root, file);
	}
	return CONFIG_FILES.map(name => path.join(root, name)).find(candidate => fs.existsSync(candidate));
}

export function readConfig(file: string): WranglerConfig {
	const text = fs.readFileSync(file, 'utf8');
	if (file.endsWith('.toml')) {
		return parseToml(text) as WranglerConfig;
	}
	return parseJsonc(text, undefined, { allowTrailingComma: true }) as WranglerConfig;
}

function findPackageEntry(startDir: string, pkgName: string): string | undefined {
	let dir = path.resolve(startDir);
	for (;;) {
		const pkgDir = path.join(dir, 'node_modules', ...pkgName.split('/'));
		const pkgJsonPath = path.join(pkgDir, 'package.json');
		if (fs.existsSync(pkgJsonPath)) {
			const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
				main?: string;
				exports?: Record<string, string | { import?: string; default?: string; }>;
			};
			const dot = pkg.exports?.['.'];
			const entry = typeof dot === 'string' ? dot : (dot?.import ?? dot?.default ?? pkg.main ?? 'index.js');
			return path.resolve(pkgDir, entry);
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return undefined;
		}
		dir = parent;
	}
}

function resolveCloudflareConfigPackage(roots: string[]): string {
	for (const dir of new Set([...roots, import.meta.dirname])) {
		try {
			const cfPkg = createRequire(path.join(dir, 'package.json')).resolve('cf/package.json');
			const fromCf = findPackageEntry(path.dirname(cfPkg), '@cloudflare/config');
			if (fromCf) {
				return fromCf;
			}
		} catch {
			// cf not installed here; check @cloudflare/config directly
		}
		const direct = findPackageEntry(dir, '@cloudflare/config');
		if (direct) {
			return direct;
		}
	}
	throw new Error('Reading cloudflare.config.ts requires cf (or @cloudflare/config): npm install -D cf');
}

/** Reads either a wrangler config or a cloudflare.config.ts, returning both the converted config and any parsed cf config. */
export async function loadConfig(file: string, options: { root?: string; mode?: string; } = {}): Promise<LoadedConfig> {
	if (!isCloudflareConfig(file)) {
		return { file, format: 'wrangler', config: readConfig(file) };
	}
	const roots = [options.root ?? path.dirname(file), path.dirname(file)];
	const pkgFile = resolveCloudflareConfigPackage(roots);
	const cfConfig = await import(pathToFileURL(pkgFile).href) as CloudflareConfigModule;
	const { config: parsed } = await cfConfig.loadAndParseConfig(file, { isPreview: false, mode: options.mode });
	const config = cfConfig.convertToWranglerConfig(parsed);
	return { file, format: 'cf', config, parsed };
}

/** The top level and each named environment, with the previews block of each, which bind and migrate separately. */
export function sections(config: WranglerConfig): WranglerConfig[] {
	return [config, ...Object.values(config.env ?? {})].flatMap(section => (section.previews ? [section, section.previews] : [section]));
}

function sorted(names: Iterable<string>): string[] {
	return [...names].toSorted((left, right) => left.localeCompare(right));
}

function activeDurableObjectExport(exported: ExportConfig): boolean {
	return exported.type === 'durable-object' && (!exported.state || exported.state === 'created' || exported.state === 'expecting-transfer');
}

/** The Durable Object classes a config expects this Worker to export. */
export function durableObjectClasses(config: WranglerConfig): string[] {
	const classes = new Set<string>();
	for (const section of sections(config)) {
		const current = new Set<string>();
		for (const binding of section.durable_objects?.bindings ?? []) {
			// a binding with script_name is to another Worker's class
			if (binding.class_name && !binding.script_name) {
				current.add(binding.class_name);
			}
		}
		for (const [name, exported] of Object.entries(section.exports ?? {})) {
			if (activeDurableObjectExport(exported)) {
				current.add(name);
			}
		}
		// in order, as a later migration may rename or delete a class an earlier one made, or make a deleted one again
		for (const migration of section.migrations ?? []) {
			for (const name of [...(migration.new_classes ?? []), ...(migration.new_sqlite_classes ?? [])]) {
				current.add(name);
			}
			for (const renamed of migration.renamed_classes ?? []) {
				if (renamed.from) {
					current.delete(renamed.from);
				}
				if (renamed.to) {
					current.add(renamed.to);
				}
			}
			for (const name of migration.deleted_classes ?? []) {
				current.delete(name);
			}
		}
		for (const name of current) {
			classes.add(name);
		}
	}
	return sorted(classes);
}

/** The Workflow classes a config expects this Worker to export. */
export function workflowClasses(config: WranglerConfig): string[] {
	const classes = new Set<string>();
	for (const section of sections(config)) {
		for (const workflow of section.workflows ?? []) {
			if (workflow.class_name && !workflow.script_name) {
				classes.add(workflow.class_name);
			}
		}
		for (const [name, exported] of Object.entries(section.exports ?? {})) {
			if (exported.type === 'workflow') {
				classes.add(name);
			}
		}
	}
	return sorted(classes);
}

/** The WorkerEntrypoint classes a config's exports expect this Worker to export. */
export function workerEntrypointClasses(config: WranglerConfig): string[] {
	const classes = new Set<string>();
	for (const section of sections(config)) {
		for (const [name, exported] of Object.entries(section.exports ?? {})) {
			if (exported.type === 'worker') {
				classes.add(name);
			}
		}
	}
	return sorted(classes);
}
