/*
** os.date() and os.time()'s libc functions for a Worker, whose time zone is always UTC: wasi-libc's, from musl, less
** their time zone database handling and locale lookups (every locale's names are C's in wasi-libc).
*/
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

/* 2000-03-01 (mod 400 year, immediately after feb29 */
#define LEAPOCH (946684800LL + 86400LL * (31 + 29))
#define DAYS_PER_400Y (365 * 400 + 97)
#define DAYS_PER_100Y (365 * 100 + 24)
#define DAYS_PER_4Y (365 * 4 + 1)

static const char UTC[] = "UTC";

static int secstotm(long long t, struct tm *tm) {
	long long days, secs, years;
	int remdays, remsecs, remyears;
	int qc_cycles, c_cycles, q_cycles;
	int months;
	int wday, yday, leap;
	static const char days_in_month[] = {31, 30, 31, 30, 31, 31, 30, 31, 30, 31, 31, 29};

	/* Reject time_t values whose year would overflow int */
	if (t < INT_MIN * 31622400LL || t > INT_MAX * 31622400LL) {
		return -1;
	}

	secs = t - LEAPOCH;
	days = secs / 86400;
	remsecs = secs % 86400;
	if (remsecs < 0) {
		remsecs += 86400;
		days--;
	}

	wday = (3 + days) % 7;
	if (wday < 0) {
		wday += 7;
	}

	qc_cycles = days / DAYS_PER_400Y;
	remdays = days % DAYS_PER_400Y;
	if (remdays < 0) {
		remdays += DAYS_PER_400Y;
		qc_cycles--;
	}

	c_cycles = remdays / DAYS_PER_100Y;
	if (c_cycles == 4) {
		c_cycles--;
	}
	remdays -= c_cycles * DAYS_PER_100Y;

	q_cycles = remdays / DAYS_PER_4Y;
	if (q_cycles == 25) {
		q_cycles--;
	}
	remdays -= q_cycles * DAYS_PER_4Y;

	remyears = remdays / 365;
	if (remyears == 4) {
		remyears--;
	}
	remdays -= remyears * 365;

	leap = !remyears && (q_cycles || !c_cycles);
	yday = remdays + 31 + 28 + leap;
	if (yday >= 365 + leap) {
		yday -= 365 + leap;
	}

	years = remyears + 4 * q_cycles + 100 * c_cycles + 400LL * qc_cycles;

	for (months = 0; days_in_month[months] <= remdays; months++) {
		remdays -= days_in_month[months];
	}

	if (months >= 10) {
		months -= 12;
		years++;
	}

	if (years + 100 > INT_MAX || years + 100 < INT_MIN) {
		return -1;
	}

	tm->tm_year = years + 100;
	tm->tm_mon = months + 2;
	tm->tm_mday = remdays + 1;
	tm->tm_wday = wday;
	tm->tm_yday = yday;

	tm->tm_hour = remsecs / 3600;
	tm->tm_min = remsecs / 60 % 60;
	tm->tm_sec = remsecs % 60;

	tm->tm_isdst = 0;
	tm->__tm_gmtoff = 0;
	tm->__tm_zone = UTC;
	return 0;
}

static long long yeartosecs(long long year, int *is_leap) {
	if (year - 2ULL <= 136) {
		int y = year;
		int leaps = (y - 68) >> 2;
		if (!((y - 68) & 3)) {
			leaps--;
			*is_leap = 1;
		} else {
			*is_leap = 0;
		}
		return 31536000 * (y - 70) + 86400 * leaps;
	}

	int cycles, centuries, leaps, rem;

	cycles = (year - 100) / 400;
	rem = (year - 100) % 400;
	if (rem < 0) {
		cycles--;
		rem += 400;
	}
	if (!rem) {
		*is_leap = 1;
		centuries = 0;
		leaps = 0;
	} else {
		if (rem >= 200) {
			if (rem >= 300) {
				centuries = 3, rem -= 300;
			} else {
				centuries = 2, rem -= 200;
			}
		} else if (rem >= 100) {
			centuries = 1, rem -= 100;
		} else {
			centuries = 0;
		}
		if (!rem) {
			*is_leap = 0;
			leaps = 0;
		} else {
			leaps = rem / 4U;
			rem %= 4U;
			*is_leap = !rem;
		}
	}

	leaps += 97 * cycles + 24 * centuries - *is_leap;

	return (year - 100) * 31536000LL + leaps * 86400LL + 946684800 + 86400;
}

static long long tmtosecs(const struct tm *tm) {
	/* a quarter of the year to a line */
	/* clang-format off */
	static const int secs_through_month[] = {
		0, 31 * 86400, 59 * 86400, 90 * 86400,
		120 * 86400, 151 * 86400, 181 * 86400, 212 * 86400,
		243 * 86400, 273 * 86400, 304 * 86400, 334 * 86400,
	};
	/* clang-format on */
	int is_leap;
	long long year = tm->tm_year;
	int month = tm->tm_mon;
	if (month >= 12 || month < 0) {
		int adj = month / 12;
		month %= 12;
		if (month < 0) {
			adj--;
			month += 12;
		}
		year += adj;
	}
	long long t = yeartosecs(year, &is_leap);
	t += secs_through_month[month];
	if (is_leap && month >= 2) {
		t += 86400;
	}
	t += 86400LL * (tm->tm_mday - 1LL);
	t += 3600LL * tm->tm_hour;
	t += 60LL * tm->tm_min;
	t += tm->tm_sec;
	return t;
}

struct tm *gmtime(const time_t *t) {
	static struct tm tm;
	if (secstotm(*t, &tm) < 0) {
		errno = EOVERFLOW;
		return NULL;
	}
	return &tm;
}

struct tm *localtime(const time_t *t) {
	return gmtime(t);
}

time_t mktime(struct tm *tm) {
	struct tm normalized;
	long long t = tmtosecs(tm);
	if ((time_t)t != t || secstotm(t, &normalized) < 0) {
		errno = EOVERFLOW;
		return -1;
	}
	*tm = normalized;
	return t;
}

/* ---------------------------------------------------------------- strftime */

static const char DAYS[] = "Sun\0Mon\0Tue\0Wed\0Thu\0Fri\0Sat\0Sunday\0Monday\0Tuesday\0Wednesday\0Thursday\0Friday\0Saturday";
static const char MONTHS[] =
	"Jan\0Feb\0Mar\0Apr\0May\0Jun\0Jul\0Aug\0Sep\0Oct\0Nov\0Dec\0"
	"January\0February\0March\0April\0May\0June\0July\0August\0September\0October\0November\0December";

/* The index'th of a list of strings separated by '\0' */
static const char *nth(const char *list, int index) {
	while (index-- > 0) {
		list += strlen(list) + 1;
	}
	return list;
}

static int isleap(int y) {
	/* Avoid overflow */
	if (y > INT_MAX - 1900) {
		y -= 2000;
	}
	y += 1900;
	return !(y % 4) && ((y % 100) || !(y % 400));
}

static int weeknum(const struct tm *tm) {
	int val = (tm->tm_yday + 7U - (tm->tm_wday + 6U) % 7) / 7;
	/* If 1 Jan is just 1-3 days past Monday, the previous week is also in this year. */
	if ((tm->tm_wday + 371U - tm->tm_yday - 2) % 7 <= 2) {
		val++;
	}
	if (!val) {
		val = 52;
		/* If 31 December of prev year a Thursday, or Friday of a leap year, then the prev year has 53 weeks. */
		int dec31 = (tm->tm_wday + 7U - tm->tm_yday - 1) % 7;
		if (dec31 == 4 || (dec31 == 5 && isleap(tm->tm_year % 400 - 1))) {
			val++;
		}
	} else if (val == 53) {
		/* If 1 January is not a Thursday, and not a Wednesday of a leap year, then this year has only 52 weeks. */
		int jan1 = (tm->tm_wday + 371U - tm->tm_yday) % 7;
		if (jan1 != 4 && (jan1 != 3 || !isleap(tm->tm_year))) {
			val = 1;
		}
	}
	return val;
}

/* Formats val into s as printf's "%lld", "%*lld" (pad '_') or "%0*lld" (pad '0') with the width, returning the length */
static size_t number(char *s, long long val, int width, int pad) {
	char digits[24];
	int len = 0;
	unsigned long long n = val < 0 ? 0ULL - (unsigned long long)val : (unsigned long long)val;
	do {
		digits[len++] = (char)('0' + n % 10);
		n /= 10;
	} while (n > 0);
	int sign = val < 0;
	int fill = 0;
	if (pad != '-' && width > len + sign) {
		fill = width - len - sign;
	}
	size_t l = 0;
	if (pad == '_') {
		while (fill-- > 0) {
			s[l++] = ' ';
		}
	}
	if (sign) {
		s[l++] = '-';
	}
	while (fill-- > 0) {
		s[l++] = '0';
	}
	while (len > 0) {
		s[l++] = digits[--len];
	}
	return l;
}

static size_t formatall(char *restrict s, size_t n, const char *restrict f, const struct tm *restrict tm);

/* One conversion: its text, with its length in *l, or NULL for an unknown conversion or one too long */
static const char *formatone(char (*s)[100], size_t *l, int f, const struct tm *tm, int pad) {
	long long val;
	const char *fmt = "-";
	int width = 2, def_pad = '0';

	switch (f) {
		case 'a':
			if (tm->tm_wday > 6U) {
				goto string;
			}
			fmt = nth(DAYS, tm->tm_wday);
			goto string;
		case 'A':
			if (tm->tm_wday > 6U) {
				goto string;
			}
			fmt = nth(DAYS, 7 + tm->tm_wday);
			goto string;
		case 'h':
		case 'b':
			if (tm->tm_mon > 11U) {
				goto string;
			}
			fmt = nth(MONTHS, tm->tm_mon);
			goto string;
		case 'B':
			if (tm->tm_mon > 11U) {
				goto string;
			}
			fmt = nth(MONTHS, 12 + tm->tm_mon);
			goto string;
		case 'c':
			fmt = "%a %b %e %T %Y";
			goto recurse;
		case 'C':
			val = (1900LL + tm->tm_year) / 100;
			goto number;
		case 'e':
			def_pad = '_';
			__attribute__((fallthrough));
		case 'd':
			val = tm->tm_mday;
			goto number;
		case 'D':
		case 'x':
			fmt = "%m/%d/%y";
			goto recurse;
		case 'F':
			fmt = "%Y-%m-%d";
			goto recurse;
		case 'g':
		case 'G':
			val = tm->tm_year + 1900LL;
			if (tm->tm_yday < 3 && weeknum(tm) != 1) {
				val--;
			} else if (tm->tm_yday > 360 && weeknum(tm) == 1) {
				val++;
			}
			if (f == 'g') {
				val %= 100;
			} else {
				width = 4;
			}
			goto number;
		case 'H':
			val = tm->tm_hour;
			goto number;
		case 'I':
			val = tm->tm_hour;
			if (!val) {
				val = 12;
			} else if (val > 12) {
				val -= 12;
			}
			goto number;
		case 'j':
			val = tm->tm_yday + 1;
			width = 3;
			goto number;
		case 'm':
			val = tm->tm_mon + 1;
			goto number;
		case 'M':
			val = tm->tm_min;
			goto number;
		case 'n':
			*l = 1;
			return "\n";
		case 'p':
			fmt = tm->tm_hour >= 12 ? "PM" : "AM";
			goto string;
		case 'r':
			fmt = "%I:%M:%S %p";
			goto recurse;
		case 'R':
			fmt = "%H:%M";
			goto recurse;
		case 's':
			val = tmtosecs(tm) - tm->__tm_gmtoff;
			width = 1;
			goto number;
		case 'S':
			val = tm->tm_sec;
			goto number;
		case 't':
			*l = 1;
			return "\t";
		case 'T':
		case 'X':
			fmt = "%H:%M:%S";
			goto recurse;
		case 'u':
			val = tm->tm_wday ? tm->tm_wday : 7;
			width = 1;
			goto number;
		case 'U':
			val = (tm->tm_yday + 7U - tm->tm_wday) / 7;
			goto number;
		case 'W':
			val = (tm->tm_yday + 7U - (tm->tm_wday + 6U) % 7) / 7;
			goto number;
		case 'V':
			val = weeknum(tm);
			goto number;
		case 'w':
			val = tm->tm_wday;
			width = 1;
			goto number;
		case 'y':
			val = (tm->tm_year + 1900LL) % 100;
			if (val < 0) {
				val = -val;
			}
			goto number;
		case 'Y':
			val = tm->tm_year + 1900LL;
			if (val >= 10000) {
				(*s)[0] = '+';
				*l = 1 + number(*s + 1, val, 0, '-');
				return *s;
			}
			width = 4;
			goto number;
		case 'z': {
			if (tm->tm_isdst < 0) {
				*l = 0;
				return "";
			}
			/* as printf's "%+.4d" */
			long off = tm->__tm_gmtoff / 3600 * 100 + tm->__tm_gmtoff % 3600 / 60;
			(*s)[0] = off < 0 ? '-' : '+';
			*l = 1 + number(*s + 1, off < 0 ? -off : off, 4, '0');
			return *s;
		}
		case 'Z':
			if (tm->tm_isdst < 0 || !tm->__tm_zone) {
				*l = 0;
				return "";
			}
			fmt = tm->__tm_zone;
			goto string;
		case '%':
			*l = 1;
			return "%";
		default:
			return NULL;
	}
number:
	*l = number(*s, val, width, pad ? pad : def_pad);
	return *s;
string:
	*l = strlen(fmt);
	return fmt;
recurse:
	*l = formatall(*s, sizeof *s, fmt, tm);
	if (!*l) {
		return NULL;
	}
	return *s;
}

static size_t formatall(char *restrict s, size_t n, const char *restrict f, const struct tm *restrict tm) {
	size_t l, k;
	char buf[100];
	const char *p;
	const char *t;
	int pad, plus;
	unsigned long width;
	for (l = 0; l < n; f++) {
		if (!*f) {
			s[l] = 0;
			return l;
		}
		if (*f != '%') {
			s[l++] = *f;
			continue;
		}
		f++;
		pad = 0;
		if (*f == '-' || *f == '_' || *f == '0') {
			pad = *f++;
		}
		if ((plus = (*f == '+'))) {
			f++;
		}
		width = 0;
		for (p = f; *p - '0' < 10U; p++) {
			width = width * 10 + (unsigned long)(*p - '0');
		}
		if (*p == 'C' || *p == 'F' || *p == 'G' || *p == 'Y') {
			if (!width && p != f) {
				width = 1;
			}
		} else {
			width = 0;
		}
		f = p;
		if (*f == 'E' || *f == 'O') {
			f++;
		}
		t = formatone(&buf, &k, *f, tm, pad);
		if (!t) {
			break;
		}
		if (width) {
			/* Trim off any sign and leading zeros, then count remaining digits to determine behavior for the + flag. */
			if (*t == '+' || *t == '-') {
				t++, k--;
			}
			for (; *t == '0' && t[1] - '0' < 10U; t++, k--) {
			}
			if (width < k) {
				width = k;
			}
			size_t d;
			for (d = 0; t[d] - '0' < 10U; d++) {
			}
			if (tm->tm_year < -1900) {
				s[l++] = '-';
				width--;
			} else if (plus && d + (width - k) >= (*p == 'C' ? 3 : 5)) {
				s[l++] = '+';
				width--;
			}
			for (; width > k && l < n; width--) {
				s[l++] = '0';
			}
		}
		if (k > n - l) {
			k = n - l;
		}
		memcpy(s + l, t, k);
		l += k;
	}
	if (n) {
		if (l == n) {
			l = n - 1;
		}
		s[l] = 0;
	}
	return 0;
}

size_t strftime(char *restrict s, size_t n, const char *restrict f, const struct tm *restrict tm) {
	return formatall(s, n, f, tm);
}
