// Copies the repository's docs/*.md into public/docs/, where the Worker reads them and readers can fetch the Markdown
import fs from 'node:fs';
import path from 'node:path';

const from = path.resolve(import.meta.dirname, '../../docs');
const to = path.resolve(import.meta.dirname, '../public/docs');

fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from)) {
	if (name.endsWith('.md')) {
		fs.copyFileSync(path.join(from, name), path.join(to, name));
	}
}
