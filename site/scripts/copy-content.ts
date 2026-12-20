// Copies the repository's docs and examples into public/, where the Worker reads them and readers can fetch them
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const publicDir = path.resolve(import.meta.dirname, '../public');

function emptyDirectory(directory: string): void {
	fs.rmSync(directory, { recursive: true, force: true });
	fs.mkdirSync(directory, { recursive: true });
}

const docs = path.join(publicDir, 'docs');
emptyDirectory(docs);
for (const name of fs.readdirSync(path.join(root, 'docs'))) {
	if (name.endsWith('.md')) {
		fs.copyFileSync(path.join(root, 'docs', name), path.join(docs, name));
	}
}

// An example's page shows its README and its source: the rest, such as package.json and static files, stays on GitHub
const SHOWN = /\.(?:lua|ts|jsonc|sql)$/;
const SKIPPED = new Set(['node_modules', 'build', 'public', '.wrangler', '.cloudflare']);

function sourceFiles(directory: string, prefix = ''): string[] {
	const files: string[] = [];
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const relative = prefix + entry.name;
		if (entry.isDirectory()) {
			if (!SKIPPED.has(entry.name)) {
				files.push(...sourceFiles(path.join(directory, entry.name), `${relative}/`));
			}
		} else if (SHOWN.test(entry.name)) {
			files.push(relative);
		}
	}
	return files;
}

// The Worker's code comes first, then its config, then everything else
function rank(file: string): number {
	if (file === 'src/main.lua') {
		return 0;
	}
	if (file.startsWith('src/')) {
		return 1;
	}
	if (file === 'wrangler.jsonc' || file === 'cloudflare.config.ts') {
		return 2;
	}
	return 3;
}

const examples = path.join(publicDir, 'examples');
emptyDirectory(examples);
const index = [];
for (const slug of fs.readdirSync(path.join(root, 'examples')).toSorted((first, second) => first.localeCompare(second))) {
	const from = path.join(root, 'examples', slug);
	const readmeFile = path.join(from, 'README.md');
	if (!fs.existsSync(readmeFile)) {
		continue;
	}
	// The README is the example's page, and its first paragraph is its summary in the list of examples
	const start = /^# (?<title>.+)\r?\n\r?\n(?<summary>.+)/.exec(fs.readFileSync(readmeFile, 'utf8'));
	if (!start?.groups) {
		throw new Error(`examples/${slug}/README.md must start with a "# title" and a one-paragraph summary`);
	}
	const { title, summary } = start.groups;
	const files = sourceFiles(from).toSorted((first, second) => rank(first) - rank(second) || first.localeCompare(second));
	for (const file of ['README.md', ...files]) {
		const to = path.join(examples, slug, file);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.copyFileSync(path.join(from, file), to);
	}
	index.push({ slug, title, summary, files });
}
fs.writeFileSync(path.join(examples, 'index.json'), JSON.stringify(index));
