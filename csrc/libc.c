/*
** Stand-ins for the parts of wasi-libc that a Worker has no use for: it has no files, environment or locales. They
** fail or answer as wasi-libc's do in a Worker, without the path resolution and locale loading those bring along.
*/
#include <errno.h>
#include <locale.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* No directories are preopened, so wasi-libc finds no file for any path */
FILE *fopen(const char *restrict path, const char *restrict mode) {
	(void)path;
	(void)mode;
	errno = ENOENT;
	return NULL;
}

FILE *freopen(const char *restrict path, const char *restrict mode, FILE *restrict f) {
	(void)path;
	(void)mode;
	(void)f;
	errno = ENOENT;
	return NULL;
}

int remove(const char *path) {
	(void)path;
	errno = ENOENT;
	return -1;
}

int rename(const char *from, const char *to) {
	(void)from;
	(void)to;
	errno = ENOENT;
	return -1;
}

/* wasi-libc's messages for the errors this code, the rest of wasi-libc linked in and the host can raise */
char *strerror(int e) {
	switch (e) {
		case EBADF:
			return "Bad file descriptor";
		case EINVAL:
			return "Invalid argument";
		case ENOENT:
			return "No such file or directory";
		case ENOMEM:
			return "Out of memory";
		case ENOSYS:
			return "Function not implemented";
		case ENOTTY:
			return "Not a tty";
		case EOVERFLOW:
			return "Value too large for data type";
		case ERANGE:
			return "Result not representable";
		case ESPIPE:
			return "Invalid seek";
		default:
			/* as wasi-libc says for 0 and the codes it doesn't know */
			return "Success";
	}
}

/* The host passes no environment variables */
char *getenv(const char *name) {
	(void)name;
	return NULL;
}

/*
** Locales only have names, as in wasi-libc, which has no locale data: every locale behaves as C. A category set to
** "C" or "POSIX" is stored as "" (wasi-libc's null locale), and LC_CTYPE keeps "C.UTF-8" where others store "".
*/
#define NAME_MAX_LEN 23
static char names[LC_ALL][NAME_MAX_LEN + 1];
static char allnames[LC_ALL * (NAME_MAX_LEN + 1)];

static void setname(int cat, const char *name) {
	size_t n = 0;
	/* with no environment, "" picks the default locale */
	if (!*name) {
		name = "C.UTF-8";
	}
	while (n < NAME_MAX_LEN && name[n] && name[n] != '/') {
		n++;
	}
	if (name[0] == '.' || name[n]) {
		name = "C.UTF-8";
		n = 7;
	}
	if (strcmp(name, "C") == 0 || strcmp(name, "POSIX") == 0 || (strcmp(name, "C.UTF-8") == 0 && cat != LC_CTYPE)) {
		n = 0;
	}
	memcpy(names[cat], name, n);
	names[cat][n] = '\0';
}

static char *getname(int cat) {
	if (names[cat][0]) {
		return names[cat];
	}
	return "C";
}

char *setlocale(int cat, const char *name) {
	if ((unsigned)cat > LC_ALL) {
		return NULL;
	}
	if (cat != LC_ALL) {
		if (name) {
			setname(cat, name);
		}
		return getname(cat);
	}
	if (name) {
		/* "a;b;..." names each category in turn; a part too long to be a name is used again for the rest */
		char part[NAME_MAX_LEN + 1] = "C.UTF-8";
		const char *p = name;
		for (int i = 0; i < LC_ALL; i++) {
			const char *end = strchr(p, ';');
			if (end == NULL) {
				end = p + strlen(p);
			}
			if (end - p <= NAME_MAX_LEN) {
				memcpy(part, p, (size_t)(end - p));
				part[end - p] = '\0';
				if (*end) {
					p = end + 1;
				}
			}
			setname(i, part);
		}
	}
	int same = 1;
	char *s = allnames;
	for (int i = 0; i < LC_ALL; i++) {
		if (strcmp(names[i], names[0]) != 0) {
			same = 0;
		}
		size_t len = strlen(getname(i));
		memcpy(s, getname(i), len);
		s[len] = ';';
		s += len + 1;
	}
	s[-1] = '\0';
	if (same) {
		return getname(0);
	}
	return allnames;
}
