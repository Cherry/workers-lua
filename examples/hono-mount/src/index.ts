import { Hono } from 'hono';
import { mount } from 'hono/mount';

import luaApp from '../build/worker.js';

const app = new Hono();

app.get('/', context => context.text('This is Hono'));
app.all('/lua/*', mount(luaApp.fetch));

export default app;
