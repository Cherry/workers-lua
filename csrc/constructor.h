/*
** Tables made by constructors with named fields, such as {x = 1, y = 2}, for ltable.c (the patch in
** scripts/build-wasm.ts). A constructor gives each table it makes the same keys in the same nodes, so the nodes are laid
** out once and copied into later tables, with the fields' values left to set.
*/

#include <stdlib.h>

#define WL_TEMPLATES 512
/* constructors with more fields than this fill their tables the usual way */
#define WL_MAXFIELDS 16
/* how many instructions after the constructor's first to look for its fields in */
#define WL_LOOKAHEAD 64

typedef struct {
	/* the instruction after the constructor's OP_NEWTABLE and its argument, while its function exists */
	const Instruction *pc;
	/* the block to copy, with a Limbox first when there are enough nodes for one, or NULL when it isn't made yet */
	char *block;
	/* set when the constructor turned out to have no fields to lay out */
	int none;
} Template;

static Template templates[WL_TEMPLATES];

/* Lays out the nodes for the fields that the instructions from pc on set in the table in register 'reg' */
static void maketemplate(lua_State *L, Template *template, int reg, unsigned size) {
	const Proto *p = ci_func(L->ci)->p;
	const Instruction *end = p->code + p->sizecode;
	struct {
		Limbox box;
		Node nodes[WL_MAXFIELDS];
	} scratch;
	Table t;
	t.node = scratch.nodes;
	t.lsizenode = cast_byte(luaO_ceillog2(size));
	t.flags = 0;
	if (haslastfree(&t)) {
		getlastfree(&t) = gnode(&t, size);
	}
	for (unsigned i = 0; i < size; i++) {
		gnext(gnode(&t, i)) = 0;
		setnilkey(gnode(&t, i));
		setempty(gval(gnode(&t, i)));
	}
	if (end - template->pc > WL_LOOKAHEAD) {
		end = template->pc + WL_LOOKAHEAD;
	}
	unsigned count = 0;
	TValue filled;
	setbtvalue(&filled);
	for (const Instruction *pc = template->pc; pc < end && count < size; pc++) {
		OpCode op = GET_OPCODE(*pc);
		int a = GETARG_A(*pc);
		if ((testAMode(op) && a == reg) || (op == OP_CALL && a < reg)) {
			/* the register has something else from here */
			break;
		}
		if (op == OP_SETFIELD && a == reg) {
			const TValue *key = &p->k[GETARG_B(*pc)];
			if (isabstkey(luaH_Hgetshortstr(&t, tsvalue(key)))) {
				insertkey(&t, key, &filled);
				count++;
			}
		}
	}
	size_t extra = extraLastfree(&t);
	size_t bytes = extra + size * sizeof(Node);
	if (count == 0 || (template->block = malloc(bytes)) == NULL) {
		template->none = 1;
		return;
	}
	for (unsigned i = 0; i < size; i++) {
		setempty(gval(gnode(&t, i)));
	}
	memcpy(template->block, (char *)scratch.nodes - extra, bytes);
}

/* Gives a new table the nodes of its constructor's template, or returns 0 when it has none */
static int copytemplate(lua_State *L, Table *t, StkId ra, const Instruction *pc, unsigned size) {
	Template *template = &templates[((uintptr_t)pc / sizeof(Instruction)) % WL_TEMPLATES];
	if (template->pc != pc) {
		if (template->pc == NULL) {
			/* made the second time, as most constructors outside loops run once */
			template->pc = pc;
		}
		return 0;
	}
	if (template->none) {
		return 0;
	}
	if (template->block == NULL) {
		maketemplate(L, template, cast_int(ra - (L->ci->func.p + 1)), size);
		if (template->block == NULL) {
			return 0;
		}
	}
	int lsize = luaO_ceillog2(size);
	size_t extra = lsize >= LIMFORLAST ? sizeof(Limbox) : 0;
	size_t bytes = extra + size * sizeof(Node);
	char *block = luaM_newblock(L, bytes);
	memcpy(block, template->block, bytes);
	t->node = (Node *)(block + extra);
	t->lsizenode = cast_byte(lsize);
	if (extra != 0) {
		/* any free nodes are found by looking from the end again */
		getlastfree(t) = gnode(t, size);
	}
	setnodummy(t);
	return 1;
}

/*
** OP_NEWTABLE: a table in ra with room for 'array' items and 'hash' other keys, a power of 2 or 0. 'pc' is the
** instruction after the constructor's first.
*/
Table *wl_newtable(lua_State *L, StkId ra, const Instruction *pc, unsigned array, unsigned hash) {
	Table *t = luaH_new(L);
	sethvalue2s(L, ra, t);
	if (hash != 0 && (hash > WL_MAXFIELDS || !copytemplate(L, t, ra, pc, hash))) {
		setnodevector(L, t, hash);
	}
	if (array != 0) {
		if (array > MAXASIZE) {
			luaG_runerror(L, "table overflow");
		}
		t->array = (Value *)luaM_newblock(L, concretesize(array)) + array;
		t->asize = array;
		*lenhint(t) = array / 2u;
		clearNewSlice(t, 0, array);
	}
	return t;
}

/* For luaF_freeproto: another function's code may get this one's addresses */
void wl_freetemplates(const Proto *p) {
	for (int i = 0; i < WL_TEMPLATES; i++) {
		Template *template = &templates[i];
		if (template->pc >= p->code && template->pc < p->code + p->sizecode) {
			free(template->block);
			*template = (Template){0};
		}
	}
}
