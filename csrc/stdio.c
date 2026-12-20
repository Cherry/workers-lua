/*
** stdio for the only streams Lua can have here, stdin, stdout and stderr (fopen always fails): musl's, without the
** locking, open file list and pluggable read and write functions it needs for any other stream.
*/
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/uio.h>
#include <unistd.h>

/* room before a read buffer for ungetc, as in musl */
#define UNGET 8

/* keeps the functions out of the -O2 code calling them, which has no need of their speed */
#define NOINLINE __attribute__((noinline))

#define F_NORD 4
#define F_NOWR 8
#define F_EOF 16
#define F_ERR 32
#define F_SVB 64

struct _IO_FILE {
	unsigned flags;
	unsigned char *rpos;
	unsigned char *rend;
	unsigned char *wpos;
	unsigned char *wbase;
	unsigned char *wend;
	unsigned char *buf;
	size_t buf_size;
	int fd;
	int lbf;
};

static unsigned char stdinbuf[BUFSIZ + UNGET];
static unsigned char stdoutbuf[BUFSIZ + UNGET];
static unsigned char stderrbuf[UNGET];

static FILE stdinfile = {.flags = F_NOWR, .buf = stdinbuf + UNGET, .buf_size = BUFSIZ, .fd = 0, .lbf = EOF};
static FILE stdoutfile = {.flags = F_NORD, .buf = stdoutbuf + UNGET, .buf_size = BUFSIZ, .fd = 1, .lbf = '\n'};
static FILE stderrfile = {.flags = F_NORD, .buf = stderrbuf + UNGET, .buf_size = 0, .fd = 2, .lbf = EOF};

#undef stdin
#undef stdout
#undef stderr
FILE *const stdin = &stdinfile;
FILE *const stdout = &stdoutfile;
FILE *const stderr = &stderrfile;

/* whether stdout has written, having stopped line buffering unless it's a terminal */
static int stdoutwritten;

/* Writes what's buffered and then len bytes of buf, returning how many of buf's were written */
static size_t writefd(FILE *f, const unsigned char *buf, size_t len) {
	if (f == stdout && !stdoutwritten) {
		stdoutwritten = 1;
		if (!(f->flags & F_SVB) && !isatty(f->fd)) {
			f->lbf = EOF;
		}
	}
	struct iovec iovs[2] = {
		{.iov_base = f->wbase, .iov_len = (size_t)(f->wpos - f->wbase)},
		{.iov_base = (void *)buf, .iov_len = len},
	};
	struct iovec *iov = iovs;
	size_t rem = iov[0].iov_len + iov[1].iov_len;
	int iovcnt = 2;
	if (!iov->iov_len) {
		iov++;
		iovcnt--;
	}
	for (;;) {
		ssize_t cnt = writev(f->fd, iov, iovcnt);
		if (cnt == (ssize_t)rem) {
			f->wend = f->buf + f->buf_size;
			f->wpos = f->wbase = f->buf;
			return len;
		}
		if (cnt < 0) {
			f->wpos = f->wbase = f->wend = 0;
			f->flags |= F_ERR;
			return iovcnt == 2 ? 0 : len - iov[0].iov_len;
		}
		rem -= (size_t)cnt;
		if ((size_t)cnt > iov[0].iov_len) {
			cnt -= (ssize_t)iov[0].iov_len;
			iov++;
			iovcnt--;
		}
		iov[0].iov_base = (char *)iov[0].iov_base + cnt;
		iov[0].iov_len -= (size_t)cnt;
	}
}

/* Reads up to len bytes into buf, filling the buffer too */
static size_t readfd(FILE *f, unsigned char *buf, size_t len) {
	struct iovec iov[2] = {
		{.iov_base = buf, .iov_len = len - !!f->buf_size},
		{.iov_base = f->buf, .iov_len = f->buf_size},
	};
	ssize_t cnt = readv(f->fd, iov, 2);
	if (cnt <= 0) {
		f->flags |= cnt ? F_ERR : F_EOF;
		return 0;
	}
	if ((size_t)cnt <= iov[0].iov_len) {
		return (size_t)cnt;
	}
	cnt -= (ssize_t)iov[0].iov_len;
	f->rpos = f->buf;
	f->rend = f->buf + cnt;
	if (f->buf_size) {
		buf[len - 1] = *f->rpos++;
	}
	return len;
}

/* The parentheses skip unistd.h's lseek macro, which would make telling the position a fd_tell the host lacks */
static off_t seekfd(FILE *f, off_t off, int whence) {
	return (lseek)(f->fd, off, whence);
}

static int toread(FILE *f) {
	if (f->wpos != f->wbase) {
		writefd(f, 0, 0);
	}
	f->wpos = f->wbase = f->wend = 0;
	if (f->flags & F_NORD) {
		f->flags |= F_ERR;
		return EOF;
	}
	f->rpos = f->rend = f->buf + f->buf_size;
	return (f->flags & F_EOF) ? EOF : 0;
}

static int towrite(FILE *f) {
	if (f->flags & F_NOWR) {
		f->flags |= F_ERR;
		return EOF;
	}
	f->rpos = f->rend = 0;
	f->wpos = f->wbase = f->buf;
	f->wend = f->buf + f->buf_size;
	return 0;
}

/* Writes l bytes of s, through the buffer if they fit, returning how many were written */
static size_t writex(const unsigned char *s, size_t l, FILE *f) {
	size_t i = 0;
	if (!f->wend && towrite(f)) {
		return 0;
	}
	if (l > (size_t)(f->wend - f->wpos)) {
		return writefd(f, s, l);
	}
	if (f->lbf >= 0) {
		/* a line buffered stream writes through the last newline */
		for (i = l; i && s[i - 1] != '\n'; i--) {
		}
		if (i) {
			size_t n = writefd(f, s, i);
			if (n < i) {
				return n;
			}
			s += i;
			l -= i;
		}
	}
	memcpy(f->wpos, s, l);
	f->wpos += l;
	return l + i;
}

NOINLINE size_t fwrite(const void *restrict src, size_t size, size_t nmemb, FILE *restrict f) {
	size_t l = size * nmemb;
	if (!size) {
		nmemb = 0;
	}
	size_t k = writex(src, l, f);
	return k == l ? nmemb : k / size;
}

NOINLINE int fputs(const char *restrict s, FILE *restrict f) {
	size_t l = strlen(s);
	return (fwrite(s, 1, l, f) == l) - 1;
}

NOINLINE int fputc(int c, FILE *f) {
	unsigned char b = (unsigned char)c;
	if (b != f->lbf && f->wpos != f->wend) {
		*f->wpos++ = b;
		return b;
	}
	if (!f->wend && towrite(f)) {
		return EOF;
	}
	if (f->wpos != f->wend && b != f->lbf) {
		*f->wpos++ = b;
		return b;
	}
	if (writefd(f, &b, 1) != 1) {
		return EOF;
	}
	return b;
}

NOINLINE size_t fread(void *restrict destv, size_t size, size_t nmemb, FILE *restrict f) {
	unsigned char *dest = destv;
	size_t len = size * nmemb;
	size_t l = len;
	if (!size) {
		nmemb = 0;
	}
	if (f->rpos != f->rend) {
		size_t k = (size_t)(f->rend - f->rpos);
		if (k > l) {
			k = l;
		}
		memcpy(dest, f->rpos, k);
		f->rpos += k;
		dest += k;
		l -= k;
	}
	while (l) {
		size_t k = toread(f) ? 0 : readfd(f, dest, l);
		if (!k) {
			return (len - l) / size;
		}
		l -= k;
		dest += k;
	}
	return nmemb;
}

NOINLINE int getc(FILE *f) {
	unsigned char c;
	if (f->rpos != f->rend) {
		return *f->rpos++;
	}
	if (!toread(f) && readfd(f, &c, 1) == 1) {
		return c;
	}
	return EOF;
}

NOINLINE char *fgets(char *restrict s, int n, FILE *restrict f) {
	char *p = s;
	if (n-- <= 1) {
		if (n) {
			return 0;
		}
		*s = 0;
		return s;
	}
	while (n) {
		if (f->rpos != f->rend) {
			unsigned char *z = memchr(f->rpos, '\n', (size_t)(f->rend - f->rpos));
			size_t k = z ? (size_t)(z - f->rpos + 1) : (size_t)(f->rend - f->rpos);
			if (k > (size_t)n) {
				k = (size_t)n;
			}
			memcpy(p, f->rpos, k);
			f->rpos += k;
			p += k;
			n -= (int)k;
			if (z || !n) {
				break;
			}
		}
		int c = getc(f);
		if (c < 0) {
			if (p == s || !feof(f)) {
				s = 0;
			}
			break;
		}
		n--;
		if ((*p++ = (char)c) == '\n') {
			break;
		}
	}
	if (s) {
		*p = 0;
	}
	return s;
}

NOINLINE int ungetc(int c, FILE *f) {
	if (c == EOF) {
		return c;
	}
	if (!f->rpos) {
		toread(f);
	}
	if (!f->rpos || f->rpos <= f->buf - UNGET) {
		return EOF;
	}
	*--f->rpos = (unsigned char)c;
	f->flags &= ~F_EOF;
	return (unsigned char)c;
}

NOINLINE int fflush(FILE *f) {
	if (!f) {
		return fflush(stdout) | fflush(stderr);
	}
	if (f->wpos != f->wbase) {
		writefd(f, 0, 0);
		if (!f->wpos) {
			return EOF;
		}
	}
	/* returns unread input, as POSIX asks */
	if (f->rpos != f->rend) {
		seekfd(f, f->rpos - f->rend, SEEK_CUR);
	}
	f->wpos = f->wbase = f->wend = 0;
	f->rpos = f->rend = 0;
	return 0;
}

NOINLINE int setvbuf(FILE *restrict f, char *restrict buf, int type, size_t size) {
	f->lbf = EOF;
	if (type == _IONBF) {
		f->buf_size = 0;
	} else if (type == _IOLBF || type == _IOFBF) {
		if (buf && size >= UNGET) {
			f->buf = (unsigned char *)buf + UNGET;
			f->buf_size = size - UNGET;
		}
		if (type == _IOLBF && f->buf_size) {
			f->lbf = '\n';
		}
	} else {
		return -1;
	}
	f->flags |= F_SVB;
	return 0;
}

NOINLINE int fseek(FILE *f, long offset, int whence) {
	off_t off = offset;
	if (whence != SEEK_CUR && whence != SEEK_SET && whence != SEEK_END) {
		errno = EINVAL;
		return -1;
	}
	/* seeks from the position of what's been read, not of what's buffered */
	if (whence == SEEK_CUR && f->rend) {
		off -= f->rend - f->rpos;
	}
	if (f->wpos != f->wbase) {
		writefd(f, 0, 0);
		if (!f->wpos) {
			return -1;
		}
	}
	f->wpos = f->wbase = f->wend = 0;
	if (seekfd(f, off, whence) < 0) {
		return -1;
	}
	f->rpos = f->rend = 0;
	f->flags &= ~F_EOF;
	return 0;
}

NOINLINE long ftell(FILE *f) {
	off_t pos = seekfd(f, 0, SEEK_CUR);
	if (pos < 0) {
		return -1;
	}
	if (f->rend) {
		pos += f->rpos - f->rend;
	} else if (f->wbase) {
		pos += f->wpos - f->wbase;
	}
	if (pos > LONG_MAX) {
		errno = EOVERFLOW;
		return -1;
	}
	return (long)pos;
}

int fclose(FILE *f) {
	return fflush(f) | close(f->fd);
}

void clearerr(FILE *f) {
	f->flags &= ~(F_EOF | F_ERR);
}

int feof(FILE *f) {
	return !!(f->flags & F_EOF);
}

int ferror(FILE *f) {
	return !!(f->flags & F_ERR);
}

static void finish(FILE *f) {
	if (f->wpos != f->wbase) {
		writefd(f, 0, 0);
	}
	if (f->rpos != f->rend) {
		seekfd(f, f->rpos - f->rend, SEEK_CUR);
	}
}

/* exit() calls this, as it does musl's, to write what's still buffered */
void __stdio_exit(void) {
	finish(stdin);
	finish(stdout);
	finish(stderr);
}
