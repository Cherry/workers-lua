/*
** Lua's trigonometric functions, from the host's Math (src/runtime/lua-vm.ts imports it whole), saving lua.wasm the
** 14 KB of wasi-libc's and their argument reduction tables. exp, log and pow stay wasi-libc's, which round better.
*/
#define IMPORT(name) __attribute__((import_module("Math"), import_name(#name)))

IMPORT(sin) double js_sin(double x);
IMPORT(cos) double js_cos(double x);
IMPORT(tan) double js_tan(double x);
IMPORT(asin) double js_asin(double x);
IMPORT(acos) double js_acos(double x);
IMPORT(atan2) double js_atan2(double y, double x);

/*
** JavaScript returns one canonical NaN, where libc's NaN results come from the arithmetic: a NaN argument's own, or
** the CPU's default NaN otherwise. tostring() shows the sign, so this makes them the way libc's would.
*/
static double result(double r, double x) {
	if (r == r) {
		return r;
	}
	/* NOLINTNEXTLINE(misc-redundant-expression): the arithmetic itself makes the NaN libc would */
	return (x - x) / (x - x);
}

double sin(double x) {
	return result(js_sin(x), x);
}

double cos(double x) {
	return result(js_cos(x), x);
}

double tan(double x) {
	return result(js_tan(x), x);
}

double asin(double x) {
	return result(js_asin(x), x);
}

double acos(double x) {
	return result(js_acos(x), x);
}

double atan2(double y, double x) {
	return result(js_atan2(y, x), y + x);
}
