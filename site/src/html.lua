local M = {}

local ENTITIES = { ['&'] = '&amp;', ['<'] = '&lt;', ['>'] = '&gt;', ['"'] = '&quot;', ["'"] = '&#39;' }

-- Text made safe for HTML, inside elements and quoted attributes
function M.escape(text)
	return (tostring(text):gsub('[&<>"\']', ENTITIES))
end

return M
