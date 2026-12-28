/*
** What lstrlib.c's patterns match characters with, in place of its own functions (the patch in scripts/build-wasm.ts).
** Classes and sets are bitmaps of the characters in them, so matching one is a lookup rather than a ctype call or a walk
** through the set's text.
*/

static int wl_inset(const unsigned *bits, int c) {
	return (bits[c >> 5] >> (c & 31)) & 1;
}

/* The characters in the class with this letter, in either case, or NULL when it isn't a class */
static const unsigned *wl_class(int letter) {
	static const unsigned alpha[8] = {0, 0, 0x07FFFFFE, 0x07FFFFFE};
	static const unsigned cntrl[8] = {0xFFFFFFFF, 0, 0, 0x80000000};
	static const unsigned digit[8] = {0, 0x03FF0000};
	static const unsigned graph[8] = {0, 0xFFFFFFFE, 0xFFFFFFFF, 0x7FFFFFFF};
	static const unsigned lower[8] = {0, 0, 0, 0x07FFFFFE};
	static const unsigned punct[8] = {0, 0xFC00FFFE, 0xF8000001, 0x78000001};
	static const unsigned space[8] = {0x3E00, 1};
	static const unsigned upper[8] = {0, 0, 0x07FFFFFE};
	static const unsigned alnum[8] = {0, 0x03FF0000, 0x07FFFFFE, 0x07FFFFFE};
	static const unsigned xdigit[8] = {0, 0x03FF0000, 0x7E, 0x7E};
	static const unsigned zero[8] = {1};
	switch (letter | 0x20) {
		case 'a':
			return alpha;
		case 'c':
			return cntrl;
		case 'd':
			return digit;
		case 'g':
			return graph;
		case 'l':
			return lower;
		case 'p':
			return punct;
		case 's':
			return space;
		case 'u':
			return upper;
		case 'w':
			return alnum;
		case 'x':
			return xdigit;
		case 'z':
			return zero;
		default:
			return NULL;
	}
}

/* a class's letter is in lower case, not a complement's upper case */
#define wl_isplain(letter) (((letter) & 0x20) != 0)

/* Adds what the set from the '[' at p to the ']' at ec matches to bits, reading it as stock Lua's matchbracketclass does */
static void wl_readset(unsigned *bits, const char *p, const char *ec) {
	int complement = p[1] == '^';
	if (complement) {
		p++;
	}
	while (++p < ec) {
		int first = cast_uchar(*p);
		int last = first;
		if (*p == L_ESC) {
			p++;
			first = last = cast_uchar(*p);
			const unsigned *class = wl_class(first);
			if (class != NULL) {
				for (int i = 0; i < 8; i++) {
					bits[i] |= wl_isplain(first) ? class[i] : ~class[i];
				}
				continue;
			}
		} else if (p[1] == '-' && p + 2 < ec) {
			p += 2;
			last = cast_uchar(*p);
		}
		for (int c = first; c <= last; c++) {
			bits[c >> 5] |= 1u << (c & 31);
		}
	}
	if (complement) {
		for (int i = 0; i < 8; i++) {
			bits[i] = ~bits[i];
		}
	}
}

/* The characters in the set from the '[' at p to the ']' at ec, kept for as long as the match state */
static const unsigned *wl_set(MatchState *ms, const char *p, const char *ec) {
	for (int i = 0; i < WL_SETS; i++) {
		if (ms->sets[i].at == p) {
			return ms->sets[i].bits;
		}
	}
	int next = ms->nextset;
	ms->nextset = (next + 1) % WL_SETS;
	ms->sets[next].at = p;
	memset(ms->sets[next].bits, 0, sizeof(ms->sets[next].bits));
	wl_readset(ms->sets[next].bits, p, ec);
	return ms->sets[next].bits;
}

#define matchbracketclass(c, p, ec) wl_inset(wl_set(ms, p, ec), c)

/*
** The first character from s on that the item at p matches, or doesn't match when 'matching' is 0: the subject's end when
** there's none
*/
static const char *wl_scan(MatchState *ms, const char *s, const char *p, const char *ep, int matching) {
	const char *end = ms->src_end;
	const unsigned *bits;
	switch (*p) {
		case '.':
			return matching ? s : end;
		case L_ESC: {
			int letter = cast_uchar(p[1]);
			bits = wl_class(letter);
			if (bits == NULL) {
				while (s < end && (cast_uchar(*s) == letter) != matching) {
					s++;
				}
				return s;
			}
			if (!wl_isplain(letter)) {
				matching = !matching;
			}
			break;
		}
		case '[': {
			bits = wl_set(ms, p, ep - 1);
			break;
		}
		default: {
			while (s < end && (*s == *p) != matching) {
				s++;
			}
			return s;
		}
	}
	while (s < end && wl_inset(bits, cast_uchar(*s)) != matching) {
		s++;
	}
	return s;
}

/* The first position from s on where the pattern p may match: where its first item does, if it has to match a character */
static const char *wl_skip(MatchState *ms, const char *s, const char *p) {
	while (p != ms->p_end && *p == '(' && p[1] != ')') {
		p++;
	}
	if (p == ms->p_end || *p == '(' || *p == ')' || *p == '$') {
		return s;
	}
	if (*p == L_ESC && (p[1] == 'b' || p[1] == 'f' || isdigit(cast_uchar(p[1])))) {
		return s;
	}
	const char *ep = classend(ms, p);
	if (*ep == '*' || *ep == '?' || *ep == '-') {
		return s;
	}
	return wl_scan(ms, s, p, ep, 1);
}

static int singlematch(MatchState *ms, const char *s, const char *p, const char *ep) {
	if (s >= ms->src_end) {
		return 0;
	}
	int c = cast_uchar(*s);
	switch (*p) {
		case '.':
			return 1;
		case L_ESC: {
			int letter = cast_uchar(p[1]);
			const unsigned *bits = wl_class(letter);
			return bits != NULL ? wl_inset(bits, c) == wl_isplain(letter) : c == letter;
		}
		case '[':
			return matchbracketclass(c, p, ep - 1);
		default:
			return cast_uchar(*p) == c;
	}
}

/*
** Try the greedy path of a sequence of captures of repeated items, with literal separators. On any failure gmatch
** retries at the same position with the full matcher, which can backtrack, take other captures or diagnose errors.
*/
static const char *wl_captures(MatchState *ms, const char *s, const char *p) {
	int level = 0;
	while (p < ms->p_end && *p == '(' && level < LUA_MAXCAPTURES) {
		p++;
		if (p == ms->p_end || *p == '(' || *p == ')' || (*p == L_ESC && (p[1] == 'b' || p[1] == 'f' || isdigit(cast_uchar(p[1]))))) {
			return NULL;
		}
		const char *ep = classend(ms, p);
		if (*ep != '+' || ep[1] != ')') {
			return NULL;
		}
		const char *end = wl_scan(ms, s, p, ep, 0);
		if (s == end) {
			return NULL;
		}
		ms->capture[level].init = s;
		ms->capture[level++].len = end - s;
		s = end;
		p = ep + 2;
		if (p == ms->p_end) {
			ms->level = level;
			return s;
		}
		if (*p != '(') {
			if (s == ms->src_end || *s != *p || *p == ')' || *p == '[' || *p == L_ESC) {
				return NULL;
			}
			p++;
			s++;
		}
	}
	return NULL;
}

/* Matches the item at p as often as it can, but at least 'least' times, and then the rest of the pattern after ep */
static const char *wl_expand(MatchState *ms, const char *s, const char *p, const char *ep, int least) {
	const char *end = wl_scan(ms, s, p, ep, 0);
	if (ep + 1 == ms->p_end) { /* nothing after it to match */
		return end - s >= least ? end : NULL;
	}
	for (; end - s >= least; end--) {
		const char *res = match(ms, end, ep + 1);
		if (res != NULL) {
			return res;
		}
	}
	return NULL;
}
