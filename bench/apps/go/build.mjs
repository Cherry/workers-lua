// Runs the build commands of workers-go's templates, which set GOOS and GOARCH in a way only a POSIX shell can.
// Usage: node build.mjs go|tinygo
import { execFileSync } from 'node:child_process';

const mode = process.argv[2];
const out = `build/${mode}`;

function run(command, args, env = {}) {
	execFileSync(command, args, { cwd: import.meta.dirname, env: { ...process.env, ...env }, stdio: 'inherit' });
}

run('go', ['run', 'github.com/syumai/workers-go/cmd/workers-assets-gen', `-mode=${mode}`, `-o=${out}`]);
if (mode === 'tinygo') {
	run('tinygo', ['build', '-o', `${out}/app.wasm`, '-target', 'wasm', '-no-debug', '.']);
} else {
	// the template keeps symbols; -s -w drops them, as the rust and cgull builds do
	run('go', ['build', '-ldflags=-s -w', '-o', `${out}/app.wasm`, '.'], { GOOS: 'js', GOARCH: 'wasm' });
}
