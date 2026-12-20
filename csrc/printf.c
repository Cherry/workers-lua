/*
** vsnprintf and fprintf: musl's exact printf, cut down to the flags, widths, precisions, "l"/"ll" modifiers and
** conversions (d i u o x X c s p e E f F g G a A) that Lua's formats use, at half the size.
*/
#include <errno.h>
#include <float.h>
#include <limits.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define MIN(a, b) ((a) < (b) ? (a) : (b))

/* Modifier flags, which all fall within 31 codepoints of the space character */
#define ALT_FORM (1U << ('#' - ' '))
#define ZERO_PAD (1U << ('0' - ' '))
#define LEFT_ADJ (1U << ('-' - ' '))
#define PAD_POS (1U << (' ' - ' '))
#define MARK_POS (1U << ('+' - ' '))
#define GROUPED (1U << ('\'' - ' '))
#define FLAGMASK (ALT_FORM | ZERO_PAD | LEFT_ADJ | PAD_POS | MARK_POS | GROUPED)

/* Where output goes: a FILE, or else a buffer, keeping what fits (with room for the terminator) */
typedef struct {
	FILE *file;
	char *buf;
	size_t size;
	size_t len;
} Sink;

static void out(Sink *f, const char *s, size_t l) {
	if (f->file) {
		fwrite(s, 1, l, f->file);
		return;
	}
	if (f->len + 1 < f->size) {
		size_t room = f->size - 1 - f->len;
		memcpy(f->buf + f->len, s, l < room ? l : room);
	}
	f->len += l;
}

static void pad(Sink *f, char c, int w, int l, int fl) {
	char pad[256];
	if (fl & (LEFT_ADJ | ZERO_PAD) || l >= w) {
		return;
	}
	l = w - l;
	memset(pad, c, l > (int)sizeof pad ? sizeof pad : (size_t)l);
	for (; l >= (int)sizeof pad; l -= sizeof pad) {
		out(f, pad, sizeof pad);
	}
	out(f, pad, (size_t)l);
}

/* a table of digits, not a string, so it has no terminator */
__attribute__((nonstring)) static const char xdigits[16] = "0123456789ABCDEF";

static char *fmt_x(uintmax_t x, char *s, int lower) {
	for (; x; x >>= 4) {
		*--s = xdigits[(x & 15)] | lower;
	}
	return s;
}

static char *fmt_o(uintmax_t x, char *s) {
	for (; x; x >>= 3) {
		*--s = '0' + (x & 7);
	}
	return s;
}

static char *fmt_u(uintmax_t x, char *s) {
	unsigned long y;
	for (; x > ULONG_MAX; x /= 10) {
		*--s = '0' + x % 10;
	}
	for (y = x; y >= 10; y /= 10) {
		*--s = '0' + y % 10;
	}
	if (y) {
		*--s = '0' + y;
	}
	return s;
}

static int fmt_fp(Sink *f, double y, int w, int p, int fl, int t) {
	/* One slot for 29 bits left of radix point, a slot for every 29-21=8 bits right of the radix point, and one final zero slot. */
	enum {
		MANT_SLOTS = 1 + (DBL_MANT_DIG - 29 + 7) / 8 + 1,
		EXP_SLOTS = (DBL_MAX_EXP + DBL_MANT_DIG + 28 + 8) / 9,
	};
	uint32_t big[MANT_SLOTS + EXP_SLOTS];
	uint32_t *a, *d, *r, *z;
	int e2 = 0, e, i, j, l;
	char buf[9 + DBL_MANT_DIG / 4], *s;
	const char *prefix = "-0X+0X 0X-0x+0x 0x";
	int pl;
	char ebuf0[3 * sizeof(int)], *ebuf = &ebuf0[3 * sizeof(int)], *estr;

	pl = 1;
	if (signbit(y)) {
		y = -y;
	} else if (fl & MARK_POS) {
		prefix += 3;
	} else if (fl & PAD_POS) {
		prefix += 6;
	} else {
		prefix++, pl = 0;
	}

	if (!isfinite(y)) {
		const char *name = (t & 32) ? "inf" : "INF";
		if (y != y) {
			name = (t & 32) ? "nan" : "NAN";
		}
		pad(f, ' ', w, 3 + pl, fl & ~ZERO_PAD);
		out(f, prefix, pl);
		out(f, name, 3);
		pad(f, ' ', w, 3 + pl, fl ^ LEFT_ADJ);
		return MAX(w, 3 + pl);
	}

	y = frexp(y, &e2) * 2;
	if (y) {
		e2--;
	}

	if ((t | 32) == 'a') {
		if (t & 32) {
			prefix += 9;
		}
		pl += 2;

		if (p >= 0 && p < (DBL_MANT_DIG - 1 + 3) / 4) {
			double round = scalbn(1, DBL_MANT_DIG - 1 - (p * 4));
			if (*prefix == '-') {
				y = -y;
				y -= round;
				y += round;
				y = -y;
			} else {
				y += round;
				y -= round;
			}
		}

		estr = fmt_u(e2 < 0 ? -e2 : e2, ebuf);
		if (estr == ebuf) {
			*--estr = '0';
		}
		*--estr = (e2 < 0 ? '-' : '+');
		*--estr = t + ('p' - 'a');

		s = buf;
		do {
			int x = y;
			*s++ = xdigits[x] | (t & 32);
			y = 16 * (y - x);
			if (s - buf == 1 && (y || p > 0 || (fl & ALT_FORM))) {
				*s++ = '.';
			}
		} while (y);

		if (p > INT_MAX - 2 - (ebuf - estr) - pl) {
			return -1;
		}
		if (p && s - buf - 2 < p) {
			l = (p + 2) + (ebuf - estr);
		} else {
			l = (s - buf) + (ebuf - estr);
		}

		pad(f, ' ', w, pl + l, fl);
		out(f, prefix, pl);
		pad(f, '0', w, pl + l, fl ^ ZERO_PAD);
		out(f, buf, s - buf);
		pad(f, '0', l - (ebuf - estr) - (s - buf), 0, 0);
		out(f, estr, ebuf - estr);
		pad(f, ' ', w, pl + l, fl ^ LEFT_ADJ);
		return MAX(w, pl + l);
	}
	if (p < 0) {
		p = 6;
	}

	if (y) {
		y *= 0x1p28, e2 -= 28;
	}

	if (e2 < 0) {
		a = r = z = big;
	} else {
		a = r = z = big + sizeof(big) / sizeof(*big) - MANT_SLOTS - 1;
	}

	do {
		*z = y;
		y = 1000000000 * (y - *z++);
	} while (y);

	while (e2 > 0) {
		uint32_t carry = 0;
		int sh = MIN(29, e2);
		for (d = z - 1; d >= a; d--) {
			uint64_t x = ((uint64_t)*d << sh) + carry;
			*d = x % 1000000000;
			carry = x / 1000000000;
		}
		if (carry) {
			*--a = carry;
		}
		while (z > a && !z[-1]) {
			z--;
		}
		e2 -= sh;
	}
	while (e2 < 0) {
		uint32_t carry = 0, *b;
		int sh = MIN(9, -e2), need = 1 + (p + DBL_MANT_DIG / 3U + 8) / 9;
		for (d = a; d < z; d++) {
			uint32_t rm = *d & ((1 << sh) - 1);
			*d = (*d >> sh) + carry;
			carry = (1000000000 >> sh) * rm;
		}
		if (!*a) {
			a++;
		}
		if (carry) {
			*z++ = carry;
		}
		/* Avoid (slow!) computation past requested precision */
		b = (t | 32) == 'f' ? r : a;
		if (z - b > need) {
			z = b + need;
		}
		e2 += sh;
	}

	if (a < z) {
		for (i = 10, e = 9 * (r - a); *a >= (uint32_t)i; i *= 10, e++) {
		}
	} else {
		e = 0;
	}

	/* Perform rounding: j is precision after the radix (possibly neg) */
	j = p - ((t | 32) != 'f') * e - ((t | 32) == 'g' && p);
	if (j < 9 * (z - r - 1)) {
		uint32_t x;
		/* We avoid C's broken division of negative numbers */
		d = r + 1 + ((j + 9 * DBL_MAX_EXP) / 9 - DBL_MAX_EXP);
		j += 9 * DBL_MAX_EXP;
		j %= 9;
		for (i = 10, j++; j < 9; i *= 10, j++) {
		}
		x = *d % i;
		/* Are there any significant digits past j? */
		if (x || d + 1 != z) {
			double round = 2 / DBL_EPSILON;
			double small;
			if ((*d / i & 1) || (i == 1000000000 && d > a && (d[-1] & 1))) {
				round += 2;
			}
			if (x < (uint32_t)i / 2) {
				small = 0x0.8p0;
			} else if (x == (uint32_t)i / 2 && d + 1 == z) {
				small = 0x1.0p0;
			} else {
				small = 0x1.8p0;
			}
			if (pl && *prefix == '-') {
				round *= -1, small *= -1;
			}
			*d -= x;
			/* Decide whether to round by probing round+small */
			if (round + small != round) {
				*d = *d + i;
				while (*d > 999999999) {
					*d-- = 0;
					if (d < a) {
						*--a = 0;
					}
					(*d)++;
				}
				for (i = 10, e = 9 * (r - a); *a >= (uint32_t)i; i *= 10, e++) {
				}
			}
		}
		if (z > d + 1) {
			z = d + 1;
		}
	}
	for (; z > a && !z[-1]; z--) {
	}

	if ((t | 32) == 'g') {
		if (!p) {
			p++;
		}
		if (p > e && e >= -4) {
			t--;
			p -= e + 1;
		} else {
			t -= 2;
			p--;
		}
		if (!(fl & ALT_FORM)) {
			/* Count trailing zeros in last place */
			if (z > a && z[-1]) {
				for (i = 10, j = 0; z[-1] % i == 0; i *= 10, j++) {
				}
			} else {
				j = 9;
			}
			if ((t | 32) == 'f') {
				p = MIN(p, MAX(0, 9 * (z - r - 1) - j));
			} else {
				p = MIN(p, MAX(0, 9 * (z - r - 1) + e - j));
			}
		}
	}
	if (p > INT_MAX - 1 - (p || (fl & ALT_FORM))) {
		return -1;
	}
	l = 1 + p + (p || (fl & ALT_FORM));
	if ((t | 32) == 'f') {
		if (e > INT_MAX - l) {
			return -1;
		}
		if (e > 0) {
			l += e;
		}
	} else {
		estr = fmt_u(e < 0 ? -e : e, ebuf);
		while (ebuf - estr < 2) {
			*--estr = '0';
		}
		*--estr = (e < 0 ? '-' : '+');
		*--estr = t;
		if (ebuf - estr > INT_MAX - l) {
			return -1;
		}
		l += ebuf - estr;
	}

	if (l > INT_MAX - pl) {
		return -1;
	}
	pad(f, ' ', w, pl + l, fl);
	out(f, prefix, pl);
	pad(f, '0', w, pl + l, fl ^ ZERO_PAD);

	if ((t | 32) == 'f') {
		if (a > r) {
			a = r;
		}
		for (d = a; d <= r; d++) {
			s = fmt_u(*d, buf + 9);
			if (d != a) {
				while (s > buf) {
					*--s = '0';
				}
			} else if (s == buf + 9) {
				*--s = '0';
			}
			out(f, s, buf + 9 - s);
		}
		if (p || (fl & ALT_FORM)) {
			out(f, ".", 1);
		}
		for (; d < z && p > 0; d++, p -= 9) {
			s = fmt_u(*d, buf + 9);
			while (s > buf) {
				*--s = '0';
			}
			out(f, s, MIN(9, p));
		}
		pad(f, '0', p + 9, 9, 0);
	} else {
		if (z <= a) {
			z = a + 1;
		}
		for (d = a; d < z && p >= 0; d++) {
			s = fmt_u(*d, buf + 9);
			if (s == buf + 9) {
				*--s = '0';
			}
			if (d != a) {
				while (s > buf) {
					*--s = '0';
				}
			} else {
				out(f, s++, 1);
				if (p > 0 || (fl & ALT_FORM)) {
					out(f, ".", 1);
				}
			}
			out(f, s, MIN(buf + 9 - s, p));
			p -= buf + 9 - s;
		}
		pad(f, '0', p + 18, 18, 0);
		out(f, estr, ebuf - estr);
	}

	pad(f, ' ', w, pl + l, fl ^ LEFT_ADJ);

	return MAX(w, pl + l);
}

static int getint(const char **s) {
	int i;
	for (i = 0; **s - '0' < 10U; (*s)++) {
		if (i > INT_MAX / 10 || **s - '0' > INT_MAX - 10 * i) {
			i = -1;
		} else {
			i = 10 * i + (**s - '0');
		}
	}
	return i;
}

static int printf_core(Sink *f, const char *fmt, va_list ap) {
	const char *a, *z, *s = fmt;
	unsigned fl;
	int w, p, xp;
	uintmax_t arg = 0;
	const void *ptr = NULL;
	double num = 0;
	int cnt = 0, l = 0;
	char buf[sizeof(uintmax_t) * 3];
	const char *prefix;
	int t, pl, lmod;

	for (;;) {
		/* This error is only specified for snprintf, but since it's unspecified for other forms, do the same. */
		if (l > INT_MAX - cnt) {
			goto overflow;
		}

		/* Update output count, end loop when fmt is exhausted */
		cnt += l;
		if (!*s) {
			break;
		}

		/* Handle literal text and %% format specifiers */
		for (a = s; *s && *s != '%'; s++) {
		}
		for (z = s; s[0] == '%' && s[1] == '%'; z++, s += 2) {
		}
		if (z - a > INT_MAX - cnt) {
			goto overflow;
		}
		l = z - a;
		out(f, a, l);
		if (l) {
			continue;
		}
		s++;

		/* Read modifier flags */
		for (fl = 0; (unsigned)*s - ' ' < 32 && (FLAGMASK & (1U << (*s - ' '))); s++) {
			fl |= 1U << (*s - ' ');
		}

		/* Read field width and precision */
		if ((w = getint(&s)) < 0) {
			goto overflow;
		}
		if (*s == '.') {
			s++;
			p = getint(&s);
			xp = 1;
		} else {
			p = -1;
			xp = 0;
		}

		/* Length modifiers: wasm's long is 32 bits, long long and intmax_t 64 */
		lmod = 0;
		while (*s == 'l' && lmod < 2) {
			lmod++;
			s++;
		}

		t = *s++;
		switch (t) {
			case 'd':
			case 'i':
				if (lmod == 2) {
					arg = va_arg(ap, long long);
				} else if (lmod == 1) {
					arg = va_arg(ap, long);
				} else {
					arg = va_arg(ap, int);
				}
				break;
			case 'o':
			case 'u':
			case 'x':
			case 'X':
				if (lmod == 2) {
					arg = va_arg(ap, unsigned long long);
				} else if (lmod == 1) {
					arg = va_arg(ap, unsigned long);
				} else {
					arg = va_arg(ap, unsigned int);
				}
				break;
			case 'c':
				if (lmod) {
					goto inval;
				}
				arg = va_arg(ap, int);
				break;
			case 's':
			case 'p':
				if (lmod) {
					goto inval;
				}
				ptr = va_arg(ap, const void *);
				arg = (uintptr_t)ptr;
				break;
			case 'e':
			case 'f':
			case 'g':
			case 'a':
			case 'E':
			case 'F':
			case 'G':
			case 'A':
				if (lmod == 2) {
					goto inval;
				}
				num = va_arg(ap, double);
				break;
			default:
				goto inval;
		}

		z = buf + sizeof(buf);
		prefix = "-+   0X0x";
		pl = 0;

		/* - and 0 flags are mutually exclusive */
		if (fl & LEFT_ADJ) {
			fl &= ~ZERO_PAD;
		}

		switch (t) {
			case 'p':
				/* as in musl, the unsigned comparison leaves p at -1 when there's no precision, so no zeros pad it */
				p = MAX(p, 2 * sizeof(void *));
				t = 'x';
				fl |= ALT_FORM;
				__attribute__((fallthrough));
			case 'x':
			case 'X':
				a = fmt_x(arg, (char *)z, t & 32);
				if (arg && (fl & ALT_FORM)) {
					prefix += (t >> 4), pl = 2;
				}
				goto ifmt_tail;
			case 'o':
				a = fmt_o(arg, (char *)z);
				if ((fl & ALT_FORM) && p < z - a + 1) {
					p = z - a + 1;
				}
				goto ifmt_tail;
			case 'd':
			case 'i':
				pl = 1;
				if (arg > INTMAX_MAX) {
					arg = -arg;
				} else if (fl & MARK_POS) {
					prefix++;
				} else if (fl & PAD_POS) {
					prefix += 2;
				} else {
					pl = 0;
				}
				__attribute__((fallthrough));
			case 'u':
				a = fmt_u(arg, (char *)z);
ifmt_tail:
				if (xp && p < 0) {
					goto overflow;
				}
				if (xp) {
					fl &= ~ZERO_PAD;
				}
				if (!arg && !p) {
					a = z;
					break;
				}
				p = MAX(p, z - a + !arg);
				break;
			case 'c':
				*(char *)(a = z - (p = 1)) = arg;
				fl &= ~ZERO_PAD;
				break;
			case 's':
				a = ptr ? ptr : "(null)";
				z = memchr(a, 0, p < 0 ? INT_MAX : p);
				if (z == NULL) {
					z = a + p;
				}
				if (p < 0 && *z) {
					goto overflow;
				}
				p = z - a;
				fl &= ~ZERO_PAD;
				break;
			default:
				if (xp && p < 0) {
					goto overflow;
				}
				l = fmt_fp(f, num, w, p, fl, t);
				if (l < 0) {
					goto overflow;
				}
				continue;
		}

		if (p < z - a) {
			p = z - a;
		}
		if (p > INT_MAX - pl) {
			goto overflow;
		}
		if (w < pl + p) {
			w = pl + p;
		}
		if (w > INT_MAX - cnt) {
			goto overflow;
		}

		pad(f, ' ', w, pl + p, fl);
		out(f, prefix, pl);
		pad(f, '0', w, pl + p, fl ^ ZERO_PAD);
		pad(f, '0', p, z - a, 0);
		out(f, a, z - a);
		pad(f, ' ', w, pl + p, fl ^ LEFT_ADJ);

		l = w;
	}

	return cnt;

inval:
	errno = EINVAL;
	return -1;
overflow:
	errno = EOVERFLOW;
	return -1;
}

int vsnprintf(char *restrict s, size_t n, const char *restrict fmt, va_list ap) {
	Sink f = {NULL, s, n, 0};
	int ret = printf_core(&f, fmt, ap);
	if (n) {
		s[f.len < n ? f.len : n - 1] = '\0';
	}
	return ret;
}

int fprintf(FILE *restrict file, const char *restrict fmt, ...) {
	va_list ap;
	va_start(ap, fmt);
	Sink f = {file, NULL, 0, 0};
	int ret = printf_core(&f, fmt, ap);
	va_end(ap);
	return ret;
}
