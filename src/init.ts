// Scaffolds a Lua Worker: a wrangler config that builds with workers-lua, a main module with a test, and the Lua
// language server settings that type it.
import fs from 'node:fs';
import path from 'node:path';

const MAIN = `local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

router:get('/', function()
	return Response.text('Hello from Lua!')
end)

router:get('/hello/:name', function(_, route)
	return Response.json({ greeting = 'Hello, ' .. route.params.name .. '!' })
end)

return router
`;

// Run by workers-lua test, inside the Worker
const TEST = `local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

describe('main', function()
	it('greets by name', function()
		local response = test.fetch('/hello/ada')
		expect(response.status):toBe(200)
		expect(response:json()):toEqual({ greeting = 'Hello, ada!' })
	end)
end)
`;

// The Lua language server's settings: Lua 5.5, with the types of the workers-lua API and of the env's bindings
const LUARC = `{
	"$schema": "https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json",
	"runtime.version": "Lua 5.5",
	"workspace.library": ["node_modules/workers-lua/types", "build/types"]
}
`;

function wranglerConfig(name: string): string {
	const date = new Date().toISOString().slice(0, 10);
	return `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": ${JSON.stringify(name)},
	"main": "build/worker.js",
	"compatibility_date": "${date}",
	"build": {
		"command": "npx workers-lua build",
		"watch_dir": "src"
	}
}
`;
}

/** Writes the starter files into dir, leaving any that exist alone. Returns the files it wrote. */
export function init(dir = '.'): string[] {
	const root = path.resolve(dir);
	const name = path.basename(root).toLowerCase().replaceAll(/[^\da-z-]+/g, '-') || 'lua-worker';
	const files: Record<string, string> = {
		'wrangler.jsonc': wranglerConfig(name),
		'src/main.lua': MAIN,
		'test/main.test.lua': TEST,
		'.luarc.json': LUARC,
		// wrangler dev reads secrets from either of .dev.vars and .env
		'.gitignore': 'node_modules\nbuild\n.wrangler\n.dev.vars*\n.env*\n',
	};
	const written: string[] = [];
	for (const [file, content] of Object.entries(files)) {
		const target = path.join(root, file);
		if (fs.existsSync(target)) {
			continue;
		}
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
		written.push(file);
	}
	return written;
}
