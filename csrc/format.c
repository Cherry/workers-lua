/*
** snprintf for Lua (see wasi_config.h), with a fast path for the integer format Lua uses for tostring(n), '..' and
** string.format('%d'), which wasi-libc's general printf makes the bulk of building strings from numbers.
*/
#include <stdarg.h>
#include <stdio.h>

__attribute__((format(printf, 3, 4))) int wl_snprintf(char *restrict out, size_t size, const char *restrict format, ...);

static int formatinteger(char *out, size_t size, long long value) {
	char digits[24];
	int len = 0;
	/* negating as unsigned handles LLONG_MIN */
	unsigned long long n = value < 0 ? 0ULL - (unsigned long long)value : (unsigned long long)value;
	do {
		digits[len++] = (char)('0' + n % 10);
		n /= 10;
	} while (n > 0);
	if (value < 0) {
		digits[len++] = '-';
	}
	/* as snprintf: writes what fits with its terminator, and returns the full length */
	if (size > 0) {
		size_t fits = (size_t)len < size ? (size_t)len : size - 1;
		for (size_t i = 0; i < fits; i++) {
			out[i] = digits[len - 1 - (int)i];
		}
		out[fits] = '\0';
	}
	return len;
}

int wl_snprintf(char *restrict out, size_t size, const char *restrict format, ...) {
	va_list args;
	va_start(args, format);
	int len;
	/* compared inline, as a strcmp call took as long as the formatting */
	if (format[0] == '%' && format[1] == 'l' && format[2] == 'l' && format[3] == 'd' && format[4] == '\0') {
		len = formatinteger(out, size, va_arg(args, long long));
	} else {
		len = vsnprintf(out, size, format, args);
	}
	va_end(args);
	return len;
}
