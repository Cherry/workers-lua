// Writing what a build generates.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes a file whole or not at all, so a build that overlaps this one (wrangler dev and a deploy, say), or whatever
 * reads its output, never finds half of it.
 */
export function writeWhole(file: string, data: Uint8Array): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, data);
		fs.renameSync(temporary, file);
	} catch {
		// Windows can't replace a file another program has open, but can write to it
		fs.writeFileSync(file, data);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

/** Writes a file unless it holds data already: unchanged, it keeps its timestamp, so wrangler dev doesn't reload. */
export function writeIfChanged(file: string, data: Uint8Array): void {
	if (!fs.existsSync(file) || !fs.readFileSync(file).equals(data)) {
		writeWhole(file, data);
	}
}
