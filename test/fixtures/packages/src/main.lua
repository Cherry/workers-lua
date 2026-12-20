-- npm packages required from Lua: smol-toml is an ES module, and shout is CommonJS that requires a Node module
local js = require('js')
local shout = require('npm:shout')
local toml = require('npm:smol-toml')
local worker = require('worker')

return {
	fetch = function(request)
		local config = toml.parse(request:text())
		local heard
		local shouter = js.new(shout.Shouter)
		shouter:on('shout', function(text)
			heard = text
		end)
		shouter:shout(config.owner.name)
		return worker.Response.json({ title = config.title, heard = heard, later = shout.later('done') })
	end,
}
