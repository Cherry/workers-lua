---@meta worker.router
-- require('worker.router'): the request router, for the Lua language server (LuaLS).

---What a route's handler is given besides the request.
---@class worker.Route
---@field params table<string, string> the :name segments, and '*' for the rest of the path
---@field query table<string, string> the query string's parameters
---@field env Env
---@field ctx ExecutionContext
---@field url URL
---@field path string
---@field href string

---@alias worker.RouteHandler fun(request: Request, route: worker.Route): worker.Result

---Middleware: return next() to continue, or a Response to answer early. next() gives a Response, even for a route
---that returns a string.
---@alias worker.Middleware fun(request: Request, route: worker.Route, next: fun(): Response): worker.Result

---@class worker.Router
---A fetch handler for the router, so it can be the module's exports or { fetch = router.fetch }.
---@field fetch fun(request: Request, env: Env, ctx: ExecutionContext): worker.Result
local Router = {}

---@return worker.Router
function Router.new() end

---Adds a route for a method ('*' for any).
---@param method string
---@param pattern string such as '/users/:id' or '/static/*'
---@param handler worker.RouteHandler
---@return worker.Router
function Router:on(method, pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:get(pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:post(pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:put(pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:patch(pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:delete(pattern, handler) end

---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:options(pattern, handler) end

---A route for any method.
---@param pattern string
---@param handler worker.RouteHandler
---@return worker.Router
function Router:any(pattern, handler) end

---Runs fn before the routes, in the order added.
---@param fn worker.Middleware
---@return worker.Router
function Router:use(fn) end

---Answers requests no route matches.
---@param handler worker.RouteHandler
---@return worker.Router
function Router:notFound(handler) end

---@param request Request
---@param env Env
---@param ctx ExecutionContext
---@return worker.Result
function Router:handle(request, env, ctx) end

return Router
