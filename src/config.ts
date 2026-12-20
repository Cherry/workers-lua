// Reads the parts of a wrangler config that workers-lua uses: the classes it exports, and the bindings it types.
import fs from 'node:fs';
import path from 'node:path';

import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';

export interface Binding {
	binding?: string;
}

interface Named {
	name?: string;
}

export interface WranglerConfig {
	durable_objects?: { bindings?: (Named & { class_name?: string; script_name?: string; })[]; };
	workflows?: (Binding & { class_name?: string; script_name?: string; })[];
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

const WRANGLER_CONFIGS = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];

/** The wrangler config file: the one named, relative to root, or the first of WRANGLER_CONFIGS that exists. */
export function findConfig(root: string, file?: string): string | undefined {
	if (file) {
		return path.resolve(root, file);
	}
	return WRANGLER_CONFIGS.map(name => path.join(root, name)).find(candidate => fs.existsSync(candidate));
}

export function readConfig(file: string): WranglerConfig {
	const text = fs.readFileSync(file, 'utf8');
	if (file.endsWith('.toml')) {
		return parseToml(text) as WranglerConfig;
	}
	return parseJsonc(text, undefined, { allowTrailingComma: true }) as WranglerConfig;
}

/** The top level and each named environment, with the previews block of each, which bind and migrate separately. */
export function sections(config: WranglerConfig): WranglerConfig[] {
	return [config, ...Object.values(config.env ?? {})].flatMap(section => (section.previews ? [section, section.previews] : [section]));
}

function sorted(names: Iterable<string>): string[] {
	return [...names].toSorted((left, right) => left.localeCompare(right));
}

/** The Durable Object classes a wrangler config expects this Worker to export. */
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

/** The Workflow classes a wrangler config expects this Worker to export. */
export function workflowClasses(config: WranglerConfig): string[] {
	const classes = new Set<string>();
	for (const section of sections(config)) {
		for (const workflow of section.workflows ?? []) {
			if (workflow.class_name && !workflow.script_name) {
				classes.add(workflow.class_name);
			}
		}
	}
	return sorted(classes);
}
