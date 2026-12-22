/*
** snprintf for Lua (see wasi_config.h), with a fast path for the formats Lua code uses most (%d, %02d, %x, %.2f and the
** like, with a width or zero padding), which take several times as long through the general printf.
*/
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

__attribute__((format(printf, 3, 4))) int wl_snprintf(char *restrict out, size_t size, const char *restrict format, ...);

/* More decimals than this, or a width of three digits, go to the general printf */
#define MAX_DECIMALS 9

typedef struct {
	int zeros;
	int width;
	/* -1 when the format has none */
	int precision;
	/* 'd', 'x', 'X' or 'f' */
	char type;
} Spec;

/* Reads a format of one item, returning 0 for one the fast path doesn't do */
static int parse(const char *p, Spec *spec) {
	if (*p++ != '%') {
		return 0;
	}
	spec->zeros = *p == '0';
	p += spec->zeros;
	spec->width = 0;
	for (int i = 0; i < 2 && *p >= '0' && *p <= '9'; i++) {
		spec->width = spec->width * 10 + (*p++ - '0');
	}
	spec->precision = -1;
	if (*p == '.') {
		p++;
		spec->precision = 0;
		if (*p >= '0' && *p <= '9') {
			spec->precision = *p++ - '0';
		}
	}
	if (*p == 'f') {
		spec->type = 'f';
		return p[1] == '\0';
	}
	if (p[0] != 'l' || p[1] != 'l' || (p[2] != 'd' && p[2] != 'x' && p[2] != 'X') || p[3] != '\0') {
		return 0;
	}
	spec->type = p[2];
	return spec->precision < 0;
}

/* Writes digits with their sign and padding, or returns -1 when they don't fit */
static int emit(char *out, size_t size, const Spec *spec, int negative, const char *digits, int count) {
	int len = count + negative;
	int padding = spec->width > len ? spec->width - len : 0;
	if ((size_t)len + (size_t)padding + 1 > size) {
		return -1;
	}
	char *p = out;
	if (!spec->zeros) {
		memset(p, ' ', (size_t)padding);
		p += padding;
	}
	if (negative) {
		*p++ = '-';
	}
	if (spec->zeros) {
		memset(p, '0', (size_t)padding);
		p += padding;
	}
	memcpy(p, digits, (size_t)count);
	p[count] = '\0';
	return len + padding;
}

/* Writes n in decimal so that it ends at end, returning its start */
static char *decimal(char *end, uint64_t n) {
	/* 32-bit division where it fits, which wasm does by multiplying rather than dividing */
	for (; n > UINT32_MAX; n /= 10) {
		*--end = (char)('0' + n % 10);
	}
	uint32_t low = (uint32_t)n;
	do {
		*--end = (char)('0' + low % 10);
		low /= 10;
	} while (low > 0);
	return end;
}

static int formatinteger(char *out, size_t size, const Spec *spec, long long value) {
	char digits[24];
	char *end = digits + sizeof digits;
	char *start = end;
	int negative = 0;
	if (spec->type == 'd') {
		negative = value < 0;
		/* negating as unsigned handles LLONG_MIN */
		start = decimal(end, negative ? 0ULL - (uint64_t)value : (uint64_t)value);
	} else {
		const char *hex = spec->type == 'x' ? "0123456789abcdef" : "0123456789ABCDEF";
		uint64_t n = (uint64_t)value;
		do {
			*--start = hex[n & 15];
			n >>= 4;
		} while (n > 0);
	}
	return emit(out, size, spec, negative, start, (int)(end - start));
}

/* Rounds the double's exact value half to even, as printf does, or returns -1 for one too large, infinite or NaN */
static int formatfixed(char *out, size_t size, const Spec *spec, double value) {
	static const uint32_t POWERS[MAX_DECIMALS + 1] = {1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000};
	int decimals = spec->precision < 0 ? 6 : spec->precision;
	uint64_t bits;
	memcpy(&bits, &value, sizeof bits);
	int exponent = (int)(bits >> 52) & 0x7ff;
	uint64_t mantissa = bits & ((1ULL << 52) - 1);
	if (exponent > 1075) {
		return -1;
	}
	uint64_t scaled = 0;
	/* the value is mantissa / 2^shift; scaled by a power of ten it's under 2^83, so past this shift it rounds to 0 */
	int shift = 1075 - exponent;
	if (shift < 100) {
		unsigned __int128 product = (unsigned __int128)(mantissa | (1ULL << 52)) * POWERS[decimals];
		unsigned __int128 whole = product >> shift;
		if (whole >> 63) {
			return -1;
		}
		scaled = (uint64_t)whole;
		if (shift > 0) {
			unsigned __int128 rest = product - (whole << shift);
			unsigned __int128 half = (unsigned __int128)1 << (shift - 1);
			if (rest > half || (rest == half && (scaled & 1))) {
				scaled++;
			}
		}
	}
	char digits[32];
	char *end = digits + sizeof digits;
	char *start = end;
	if (decimals > 0) {
		uint64_t fraction = scaled % POWERS[decimals];
		scaled /= POWERS[decimals];
		start = decimal(end, fraction);
		while (end - start < decimals) {
			*--start = '0';
		}
		*--start = '.';
	}
	start = decimal(start, scaled);
	return emit(out, size, spec, (int)(bits >> 63), start, (int)(end - start));
}

int wl_snprintf(char *restrict out, size_t size, const char *restrict format, ...) {
	va_list args;
	int len = -1;
	Spec spec;
	if (parse(format, &spec)) {
		va_start(args, format);
		if (spec.type == 'f') {
			len = formatfixed(out, size, &spec, va_arg(args, double));
		} else {
			len = formatinteger(out, size, &spec, va_arg(args, long long));
		}
		va_end(args);
	}
	if (len < 0) {
		va_start(args, format);
		len = vsnprintf(out, size, format, args);
		va_end(args);
	}
	return len;
}
