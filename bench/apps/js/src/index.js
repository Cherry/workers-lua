const TEXT = { 'content-type': 'text/plain;charset=UTF-8' };

function fib(num) {
	return num < 2 ? num : fib(num - 1) + fib(num - 2);
}

function joinedLength() {
	const parts = [];
	for (let i = 0; i < 10000; i++) {
		parts.push(`item-${i}`);
	}
	return parts.join(',').length;
}

export default {
	async fetch(request, env) {
		const { pathname } = new URL(request.url);
		const method = request.method;

		if (method === 'GET') {
			if (pathname === '/') {
				return new Response('Hello World!', { headers: TEXT });
			}
			if (pathname.startsWith('/json/')) {
				const name = pathname.slice('/json/'.length);
				if (name && !name.includes('/')) {
					return Response.json({ greeting: `Hello, ${name}!`, items: [1, 2, 3] });
				}
			}
			if (pathname.startsWith('/fib/')) {
				const num = pathname.slice('/fib/'.length);
				if (num && !num.includes('/')) {
					return new Response(String(fib(Number.parseInt(num, 10))), { headers: TEXT });
				}
			}
			if (pathname === '/strings') {
				return new Response(String(joinedLength()), { headers: TEXT });
			}
			if (pathname === '/kv') {
				return new Response((await env.KV.get('greeting')) ?? 'missing', { headers: TEXT });
			}
		} else if (method === 'POST' && pathname === '/echo') {
			const { name, items } = await request.json();
			let sum = 0;
			for (const item of items) {
				sum += item;
			}
			return Response.json({ name, count: items.length, sum });
		}

		return new Response('Not Found', { status: 404, headers: TEXT });
	},
};
