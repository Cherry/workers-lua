import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// @ts-expect-error -- a plain JavaScript module that semantic-release loads
import { analyzeCommits } from '../scripts/release-commits.js';

const dir = path.resolve(import.meta.dirname, '..', '.cache', 'release-commits');

function git(...args: string[]): string {
	// a throwaway repository, so its commits aren't signed with the user's key
	return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
}

function commit(message: string, ...files: string[]): { hash: string; message: string; } {
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), message);
	}
	git('add', '-A');
	git('commit', '-q', '-m', message);
	return { hash: git('rev-parse', 'HEAD'), message };
}

describe('release commits', () => {
	it('releases for changes to the package, not for ones only to the site or docs', async () => {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true });
		git('init', '-q');
		const site = commit('feat: a new page', 'site/src/main.lua', 'docs/page.md');
		const fix = commit('fix: a bug', 'src/build.ts', 'docs/build.md');
		const logger = { log() {} };

		expect(await analyzeCommits({}, { commits: [site], cwd: dir, logger })).toBeNull();
		expect(await analyzeCommits({}, { commits: [site, fix], cwd: dir, logger })).toBe('patch');
	});
});
