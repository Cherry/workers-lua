// Wraps semantic-release's commit analyzer and release notes generator so commits that only touch the website or the
// docs are left out: neither is in the npm package, and the site deploys on its own, so a feat: there shouldn't release.
import { execFileSync } from 'node:child_process';

import * as commitAnalyzer from '@semantic-release/commit-analyzer';
import * as notesGenerator from '@semantic-release/release-notes-generator';

const WEBSITE_ONLY = ['site/', 'docs/'];

export function touchesPackage(hash, cwd) {
	const files = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', hash], { cwd, encoding: 'utf8' })
		.split('\n')
		.filter(Boolean);
	return files.some(file => !WEBSITE_ONLY.some(prefix => file.startsWith(prefix)));
}

function withoutWebsiteOnly(context) {
	return { ...context, commits: context.commits.filter(commit => touchesPackage(commit.hash, context.cwd)) };
}

export function analyzeCommits(pluginConfig, context) {
	return commitAnalyzer.analyzeCommits(pluginConfig, withoutWebsiteOnly(context));
}

export function generateNotes(pluginConfig, context) {
	return notesGenerator.generateNotes(pluginConfig, withoutWebsiteOnly(context));
}
