/*
** malloc in place of wasi-libc's dlmalloc, smaller and quicker for Lua's many small blocks: each 16 KiB chunk, found by
** rounding a block's address down, is a slab of one size class or starts a run holding a large block or free space.
*/
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define CHUNK_BITS 14
#define CHUNK_SIZE ((size_t)1 << CHUNK_BITS)
#define PAGE_BITS 16

/* Size classes 1-16 step by 8 bytes to 128, then each doubling has 8 classes, up to two blocks a slab */
#define CLASSES 63
#define SMALL_MAX 7680

#define FREE 0
#define LARGE 0xffff

typedef struct Chunk {
	/* a size class, LARGE or FREE */
	uint16_t kind;
	/* whether a slab is in its class's list of slabs with free blocks */
	uint16_t listed;
	/* the chunks a large block or free run spans; a slab's blocks in use */
	uint32_t count;
	/* a slab's free blocks, each holding the next */
	void *free;
	/* the end of a slab's blocks handed out so far, where new ones come from once its free list is empty */
	char *bump;
	/* neighbours in a class's list of slabs with free blocks, or in the free runs, which are kept in address order */
	struct Chunk *next;
	struct Chunk *prev;
	uint32_t pad[2];
} Chunk;

/* Blocks start after the header, at a multiple of 16 bytes */
#define HEADER sizeof(Chunk)
_Static_assert(sizeof(Chunk) == 32, "chunk header size");

#define CHUNK_OF(p) ((Chunk *)((uintptr_t)(p) & ~(CHUNK_SIZE - 1)))
#define CHUNK_AT(c, n) ((Chunk *)((char *)(c) + ((size_t)(n) << CHUNK_BITS)))

extern unsigned char __heap_base;

/* the slab each class allocates from, and its other slabs with free blocks */
static Chunk *current[CLASSES + 1];
static Chunk *partial[CLASSES + 1];
static Chunk *freeruns;
/* the end of the chunks, which tile the heap from the first chunk boundary after the program's data */
static uintptr_t heapend;

static unsigned sizeclass(size_t n) {
	if (n <= 128) {
		return n == 0 ? 1 : (unsigned)((n + 7) >> 3);
	}
	unsigned e = 31 - (unsigned)__builtin_clz((unsigned)(n - 1));
	return 9 + ((e - 7) << 3) + (unsigned)((n - 1) >> (e - 3));
}

static size_t classsize(unsigned c) {
	if (c <= 16) {
		return (size_t)c << 3;
	}
	unsigned k = c - 17;
	return (size_t)(9 + (k & 7)) << (4 + (k >> 3));
}

static void unlink(Chunk **list, Chunk *c) {
	if (c->prev) {
		c->prev->next = c->next;
	} else {
		*list = c->next;
	}
	if (c->next) {
		c->next->prev = c->prev;
	}
}

/* Returns a run of chunks to the free runs, merging it with the runs either side */
static void putchunks(Chunk *c, uint32_t count) {
	Chunk *prev = NULL;
	Chunk *next = freeruns;
	while (next && next < c) {
		prev = next;
		next = next->next;
	}
	c->kind = FREE;
	c->count = count;
	if (next && CHUNK_AT(c, count) == next) {
		c->count += next->count;
		next = next->next;
	}
	if (prev && CHUNK_AT(prev, prev->count) == c) {
		prev->count += c->count;
		c = prev;
	} else {
		c->prev = prev;
		if (prev) {
			prev->next = c;
		} else {
			freeruns = c;
		}
	}
	c->next = next;
	if (next) {
		next->prev = c;
	}
}

/* Grows memory by at least count chunks, adding them to the free runs */
static int grow(uint32_t count) {
	if (!heapend) {
		heapend = ((uintptr_t)&__heap_base + CHUNK_SIZE - 1) & ~(CHUNK_SIZE - 1);
	}
	/* in 64 bits, as a request for nearly all of memory overflows wasm32's size_t */
	uint64_t memend = (uint64_t)__builtin_wasm_memory_size(0) << PAGE_BITS;
	uint64_t end = (uint64_t)heapend + ((uint64_t)count << CHUNK_BITS);
	if (end > memend) {
		uint64_t pages = (end - memend + (1 << PAGE_BITS) - 1) >> PAGE_BITS;
		if (__builtin_wasm_memory_grow(0, (size_t)pages) == (size_t)-1) {
			return 0;
		}
		memend += pages << PAGE_BITS;
	}
	Chunk *c = (Chunk *)heapend;
	heapend = (uintptr_t)memend;
	putchunks(c, (uint32_t)((memend - (uintptr_t)c) >> CHUNK_BITS));
	return 1;
}

/* Takes a run of count chunks: the lowest free run big enough, or new memory */
static Chunk *getchunks(uint32_t count) {
	Chunk *c = freeruns;
	Chunk *last = NULL;
	while (c && c->count < count) {
		last = c;
		c = c->next;
	}
	if (c == NULL) {
		/* memory grows by what the free run ending the heap, if any, lacks */
		uint32_t have = 0;
		if (last && (uintptr_t)CHUNK_AT(last, last->count) == heapend) {
			have = last->count;
		}
		if (!grow(count - have)) {
			return NULL;
		}
		return getchunks(count);
	}
	unlink(&freeruns, c);
	if (c->count > count) {
		putchunks(CHUNK_AT(c, count), c->count - count);
	}
	c->count = count;
	return c;
}

static void *smallmalloc(unsigned cls) {
	Chunk *s = current[cls];
	if (s) {
		void *p = s->free;
		if (p) {
			s->free = *(void **)p;
			s->count++;
			return p;
		}
		size_t size = classsize(cls);
		if (s->bump + size <= (char *)s + CHUNK_SIZE) {
			p = s->bump;
			s->bump += size;
			s->count++;
			return p;
		}
	}
	/* the current slab is full: continue with one that has free blocks, or a new one */
	s = partial[cls];
	if (s) {
		unlink(&partial[cls], s);
		s->listed = 0;
	} else {
		s = getchunks(1);
		if (s == NULL) {
			return NULL;
		}
		s->kind = (uint16_t)cls;
		s->listed = 0;
		s->count = 0;
		s->free = NULL;
		s->bump = (char *)s + HEADER;
	}
	current[cls] = s;
	return smallmalloc(cls);
}

static void smallfree(Chunk *s, void *p) {
	unsigned cls = s->kind;
	*(void **)p = s->free;
	s->free = p;
	s->count--;
	if (s == current[cls]) {
		return;
	}
	if (s->count == 0) {
		if (s->listed) {
			unlink(&partial[cls], s);
		}
		putchunks(s, 1);
		return;
	}
	if (!s->listed) {
		s->listed = 1;
		s->prev = NULL;
		s->next = partial[cls];
		if (s->next) {
			s->next->prev = s;
		}
		partial[cls] = s;
	}
}

/* The chunks for a large block of n bytes, or 0 when it's too large */
static uint32_t chunksfor(size_t n) {
	if (n > UINT32_MAX - HEADER - CHUNK_SIZE) {
		return 0;
	}
	return (uint32_t)((n + HEADER + CHUNK_SIZE - 1) >> CHUNK_BITS);
}

void *malloc(size_t n) {
	void *p = NULL;
	if (n <= SMALL_MAX) {
		p = smallmalloc(sizeclass(n));
	} else if (chunksfor(n)) {
		Chunk *c = getchunks(chunksfor(n));
		if (c) {
			c->kind = LARGE;
			p = (char *)c + HEADER;
		}
	}
	if (p == NULL) {
		errno = ENOMEM;
	}
	return p;
}

void free(void *p) {
	if (p == NULL) {
		return;
	}
	Chunk *c = CHUNK_OF(p);
	if (c->kind == LARGE) {
		putchunks(c, c->count);
	} else {
		smallfree(c, p);
	}
}

void *calloc(size_t count, size_t size) {
	size_t n;
	if (__builtin_mul_overflow(count, size, &n)) {
		errno = ENOMEM;
		return NULL;
	}
	void *p = malloc(n);
	if (p) {
		memset(p, 0, n);
	}
	return p;
}

/* Resizes a large block in place to count chunks, shrinking it or growing it into the free run after it */
static int resize(Chunk *c, uint32_t count) {
	if (count <= c->count) {
		if (count < c->count) {
			putchunks(CHUNK_AT(c, count), c->count - count);
			c->count = count;
		}
		return 1;
	}
	Chunk *next = CHUNK_AT(c, c->count);
	if ((uintptr_t)next == heapend && !grow(count - c->count)) {
		return 0;
	}
	uint32_t want = count - c->count;
	if (next->kind != FREE || next->count < want) {
		return 0;
	}
	unlink(&freeruns, next);
	if (next->count > want) {
		putchunks(CHUNK_AT(next, want), next->count - want);
	}
	c->count = count;
	return 1;
}

void *realloc(void *p, size_t n) {
	if (p == NULL) {
		return malloc(n);
	}
	if (n == 0) {
		free(p);
		return NULL;
	}
	Chunk *c = CHUNK_OF(p);
	size_t old;
	if (c->kind != LARGE) {
		if (n <= SMALL_MAX && sizeclass(n) == c->kind) {
			return p;
		}
		old = classsize(c->kind);
	} else {
		if (n > SMALL_MAX && chunksfor(n) && resize(c, chunksfor(n))) {
			return p;
		}
		old = ((size_t)c->count << CHUNK_BITS) - HEADER;
	}
	void *q = malloc(n);
	if (q) {
		memcpy(q, p, old < n ? old : n);
		free(p);
	}
	return q;
}

static void scrubslab(Chunk *s, size_t size) {
	for (char *p = s->free; p; p = *(char **)p) {
		memset(p + sizeof(void *), 0, size - sizeof(void *));
	}
	memset(s->bump, 0, (size_t)((char *)s + CHUNK_SIZE - s->bump));
}

/* Zeroes the memory not in use, all but the links between free blocks, so a snapshot of memory can leave it out */
__attribute__((export_name("wl_scrub"))) void wl_scrub(void) {
	for (unsigned cls = 1; cls <= CLASSES; cls++) {
		size_t size = classsize(cls);
		if (current[cls]) {
			scrubslab(current[cls], size);
		}
		for (Chunk *s = partial[cls]; s; s = s->next) {
			scrubslab(s, size);
		}
	}
	for (Chunk *r = freeruns; r; r = r->next) {
		memset((char *)r + HEADER, 0, ((size_t)r->count << CHUNK_BITS) - HEADER);
	}
}
