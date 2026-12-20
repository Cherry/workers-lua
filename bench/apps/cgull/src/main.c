#include <cgull.h>
#include <stdlib.h>
#include <string.h>

static void text(cg_res *res, const char *s) {
	cg_set_header(res, "Content-Type", "text/plain;charset=UTF-8");
	cg_puts(res, s);
}

static void index_page(cg_req *req, cg_res *res) {
	text(res, "Hello World!");
}

static void json_greeting(cg_req *req, cg_res *res) {
	cg_json(res, 200,
	        cg_sprintf("{\"greeting\":%s,\"items\":[1,2,3]}",
	                   cg_json_str(cg_sprintf("Hello, %s!", cg_param(req, "name")))));
}

static void echo(cg_req *req, cg_res *res) {
	size_t len;
	const char *body = cg_body(req, &len);
	cg_json_value *doc = cg_json_parse(body, len);
	cg_json_value *items = cg_json_get(doc, "items");
	int count = cg_json_len(items);
	long long sum = 0;
	for (int i = 0; i < count; i++) sum += cg_json_int(cg_json_at(items, i));
	cg_json(res, 200,
	        cg_sprintf("{\"name\":%s,\"count\":%d,\"sum\":%lld}",
	                   cg_json_str(cg_json_str_val(cg_json_get(doc, "name"))), count, sum));
}

static long long fib(int n) {
	return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

static void fib_page(cg_req *req, cg_res *res) {
	text(res, cg_sprintf("%lld", fib(atoi(cg_param(req, "n")))));
}

static void strings_page(cg_req *req, cg_res *res) {
	enum { N = 10000 };
	char *parts[N];
	size_t total = N - 1;
	for (int i = 0; i < N; i++) {
		parts[i] = cg_sprintf("item-%d", i);
		total += strlen(parts[i]);
	}
	char *joined = malloc(total + 1);
	char *p = joined;
	for (int i = 0; i < N; i++) {
		if (i) *p++ = ',';
		size_t n = strlen(parts[i]);
		memcpy(p, parts[i], n);
		p += n;
	}
	*p = '\0';
	text(res, cg_sprintf("%zu", strlen(joined)));
}

static void kv_page(cg_req *req, cg_res *res) {
	size_t len;
	const char *value = cg_kv_get("KV", "greeting", &len);
	cg_set_header(res, "Content-Type", "text/plain;charset=UTF-8");
	if (value) {
		cg_write(res, value, len);
	} else {
		cg_puts(res, "missing");
	}
}

static void not_found(cg_req *req, cg_res *res) {
	text(res, "Not Found");
}

int main(void) {
	cg_get("/", index_page);
	cg_get("/json/:name", json_greeting);
	cg_post("/echo", echo);
	cg_get("/fib/:n", fib_page);
	cg_get("/strings", strings_page);
	cg_get("/kv", kv_page);
	cg_not_found(not_found);
	return cg_run();
}
