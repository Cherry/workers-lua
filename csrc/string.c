/*
** Simple loops for the short strings Lua passes (modes, options, numerals, paths), smaller than wasi-libc's
** word-at-a-time versions, and a memcmp comparing 8 bytes at a time for string interning.
*/
#include <stdint.h>
#include <string.h>

int memcmp(const void *a, const void *b, size_t n) {
	const unsigned char *l = a;
	const unsigned char *r = b;
	for (; n >= 8; n -= 8, l += 8, r += 8) {
		uint64_t x;
		uint64_t y;
		memcpy(&x, l, 8);
		memcpy(&y, r, 8);
		if (x != y) {
			break;
		}
	}
	for (; n && *l == *r; n--, l++, r++) {
	}
	return n ? *l - *r : 0;
}

char *strchr(const char *s, int c) {
	for (;; s++) {
		if (*s == (char)c) {
			return (char *)s;
		}
		if (!*s) {
			return NULL;
		}
	}
}

size_t strspn(const char *s, const char *accept) {
	const char *p = s;
	while (*p && strchr(accept, *p)) {
		p++;
	}
	return (size_t)(p - s);
}

char *strpbrk(const char *s, const char *accept) {
	for (; *s; s++) {
		if (strchr(accept, *s)) {
			return (char *)s;
		}
	}
	return NULL;
}

char *strcpy(char *restrict dest, const char *restrict src) {
	char *d = dest;
	while ((*d++ = *src++)) {
	}
	return dest;
}

char *strstr(const char *haystack, const char *needle) {
	size_t len = strlen(needle);
	for (;; haystack++) {
		if (strncmp(haystack, needle, len) == 0) {
			return (char *)haystack;
		}
		if (!*haystack) {
			return NULL;
		}
	}
}
