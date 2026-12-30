/**
 * Linear-time, boolean-only regex matcher using a Thompson NFA simulation.
 * Unlike V8's backtracking RegExp, evaluation is O(text.length * states) with
 * no backtracking, so nested/overlapping quantifiers cannot hang.
 *
 * Supports a case-insensitive JS regex subset; unsupported or invalid syntax
 * throws SyntaxError so callers can fall back to literal substring matching.
 */

export const REGEX_BUDGET_ERROR =
	"Regex scan time budget exceeded; simplify pattern or use regex: false";

export interface SafeRegex {
	test(text: string, deadlineMs?: number): boolean;
}

type CharPred = (ch: string) => boolean;
type Assertion = (text: string, pos: number) => boolean;

interface State {
	eps: number[];
	asserts: Array<{ check: Assertion; to: number }>;
	chars: Array<{ pred: CharPred; to: number }>;
}

type Node =
	| { kind: "char"; pred: CharPred }
	| { kind: "assert"; check: Assertion }
	| { kind: "concat"; items: Node[] }
	| { kind: "alt"; branches: Node[] }
	| { kind: "repeat"; node: Node; min: number; max: number };

interface Frag {
	start: number;
	/** States whose epsilon list must be patched to the next fragment. */
	out: number[];
}

const MAX_NESTING = 32;
const MAX_STATES = 4000;
const MAX_REPEAT = 1000;
const MAX_CACHE = 32;
const MAX_CACHED_STATES = 500;

const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);
const WHITESPACE = new Set([
	"\u0009", "\u000a", "\u000b", "\u000c", "\u000d", "\u0020", "\u00a0", "\u1680",
	"\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007",
	"\u2008", "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff",
]);
const CONTROL_ESCAPES: Record<string, string> = {
	n: "\n",
	r: "\r",
	t: "\t",
	f: "\f",
	v: "\v",
};

const anyChar: CharPred = (ch) => !LINE_TERMINATORS.has(ch);
const isDigit: CharPred = (ch) => ch >= "0" && ch <= "9";
const isWordChar: CharPred = (ch) =>
	(ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || isDigit(ch) || ch === "_";

const SHORTHAND: Record<string, CharPred> = {
	d: isDigit,
	D: (ch) => !isDigit(ch),
	w: isWordChar,
	W: (ch) => !isWordChar(ch),
	s: (ch) => WHITESPACE.has(ch),
	S: (ch) => !WHITESPACE.has(ch),
};

/** ECMA-262 non-unicode Canonicalize used by RegExp's /i flag. */
function canonicalize(ch: string): string {
	const upper = ch.toUpperCase();
	if (upper.length !== 1) return ch;
	// Non-ASCII chars whose uppercase is ASCII (e.g. ſ) are not folded in /i.
	if (ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) return ch;
	return upper;
}

function literalPred(ch: string): CharPred {
	const folded = canonicalize(ch);
	return (c) => c === folded;
}

function rangePred(lo: string, hi: string): CharPred {
	// Class ranges keep raw code-unit endpoints; /i tests the canonicalized input
	// and its lowercase variant (excluding non-ASCII -> ASCII folds like K).
	return (ch) => {
		if (lo <= ch && ch <= hi) return true;
		const lower = ch.toLowerCase();
		if (
			lower.length === 1 &&
			(ch.charCodeAt(0) < 128 || lower.charCodeAt(0) >= 128) &&
			lo <= lower &&
			lower <= hi
		) {
			return true;
		}
		return false;
	};
}

function isWordAt(text: string, pos: number): boolean {
	return pos >= 0 && pos < text.length && isWordChar(text[pos]);
}

const startAssertion: Assertion = (_text, pos) => pos === 0;
const endAssertion: Assertion = (text, pos) => pos === text.length;
const wordBoundary: Assertion = (text, pos) =>
	isWordAt(text, pos - 1) !== isWordAt(text, pos);
const nonWordBoundary: Assertion = (text, pos) =>
	isWordAt(text, pos - 1) === isWordAt(text, pos);

class Parser {
	private pos = 0;
	private depth = 0;

	constructor(private readonly src: string) {}

	parse(): Node {
		const node = this.parseAlternation();
		if (this.pos !== this.src.length) throw new SyntaxError("unmatched `)`");
		return node;
	}

	private parseAlternation(): Node {
		const branches = [this.parseConcat()];
		while (this.src[this.pos] === "|") {
			this.pos++;
			branches.push(this.parseConcat());
		}
		return branches.length === 1 ? branches[0] : { kind: "alt", branches };
	}

	private parseConcat(): Node {
		const items: Node[] = [];
		while (
			this.pos < this.src.length &&
			this.src[this.pos] !== "|" &&
			this.src[this.pos] !== ")"
		) {
			items.push(this.parseQuantified());
		}
		return items.length === 1 ? items[0] : { kind: "concat", items };
	}

	private parseQuantified(): Node {
		const node = this.parseAtom();
		const quant = this.readQuantifier();
		if (!quant) return node;
		if (quant.min > MAX_REPEAT || (quant.max !== Infinity && quant.max > MAX_REPEAT)) {
			throw new SyntaxError(`quantifier exceeds ${MAX_REPEAT}`);
		}
		if (quant.max !== Infinity && quant.min > quant.max) {
			throw new SyntaxError("numbers out of order in {} quantifier");
		}
		if (this.src[this.pos] === "?") this.pos++; // Lazy modifier is irrelevant for boolean matching.
		return { kind: "repeat", node, min: quant.min, max: quant.max };
	}

	private readQuantifier(): { min: number; max: number } | undefined {
		const ch = this.src[this.pos];
		if (ch === "*") {
			this.pos++;
			return { min: 0, max: Infinity };
		}
		if (ch === "+") {
			this.pos++;
			return { min: 1, max: Infinity };
		}
		if (ch === "?") {
			this.pos++;
			return { min: 0, max: 1 };
		}
		if (ch === "{") return this.readBraceQuantifier();
		return undefined;
	}

	private readBraceQuantifier(): { min: number; max: number } | undefined {
		const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos));
		if (!m) return undefined;
		const min = Number(m[1]);
		const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
		this.pos += m[0].length;
		return { min, max };
	}

	private parseAtom(): Node {
		const ch = this.src[this.pos];
		if (ch === undefined) throw new SyntaxError("unexpected end of pattern");
		if (ch === "^") {
			this.pos++;
			return { kind: "assert", check: startAssertion };
		}
		if (ch === "$") {
			this.pos++;
			return { kind: "assert", check: endAssertion };
		}
		if (ch === ".") {
			this.pos++;
			return { kind: "char", pred: anyChar };
		}
		if (ch === "\\") return this.parseEscape();
		if (ch === "[") return this.parseCharClass();
		if (ch === "(") return this.parseGroup();
		if (ch === "*" || ch === "+" || ch === "?") {
			throw new SyntaxError("nothing to repeat");
		}
		if (ch === "{" && this.readBraceQuantifier()) {
			throw new SyntaxError("nothing to repeat");
		}
		this.pos++;
		return { kind: "char", pred: literalPred(ch) };
	}

	private parseGroup(): Node {
		this.pos++; // '('
		this.depth++;
		if (this.depth > MAX_NESTING) throw new SyntaxError("nesting depth exceeds 32");
		try {
			if (this.src[this.pos] === "?") {
				if (this.src[this.pos + 1] !== ":") {
					throw new SyntaxError(
						"lookaround, named groups, and flags are not supported",
					);
				}
				this.pos += 2;
			}
			const inner = this.parseAlternation();
			if (this.src[this.pos] !== ")") throw new SyntaxError("unterminated group");
			this.pos++;
			return inner;
		} finally {
			this.depth--;
		}
	}

	private parseEscape(): Node {
		const ch = this.src[this.pos + 1];
		if (ch === undefined) throw new SyntaxError("trailing backslash");
		if (ch >= "1" && ch <= "9") throw new SyntaxError("backreferences are not supported");
		if (ch === "0") {
			const next = this.src[this.pos + 2];
			if (next >= "0" && next <= "9") throw new SyntaxError("octal escapes are not supported");
			this.pos += 2;
			return { kind: "char", pred: literalPred("\0") };
		}
		if (ch === "b" || ch === "B") {
			this.pos += 2;
			return {
				kind: "assert",
				check: ch === "b" ? wordBoundary : nonWordBoundary,
			};
		}
		const shortcut = SHORTHAND[ch];
		if (shortcut) {
			this.pos += 2;
			return { kind: "char", pred: shortcut };
		}
		const control = CONTROL_ESCAPES[ch];
		if (control !== undefined) {
			this.pos += 2;
			return { kind: "char", pred: literalPred(control) };
		}
		if (ch === "x" || ch === "u") {
			const escaped = this.readHexEscape();
			this.pos += escaped.length;
			return { kind: "char", pred: literalPred(escaped.value) };
		}
		if (/[A-Za-z0-9]/.test(ch)) {
			throw new SyntaxError(`unsupported escape \\${ch}`);
		}
		this.pos += 2;
		return { kind: "char", pred: literalPred(ch) };
	}

	/** Non-unicode JS semantics: `\xHH`/`\uHHHH` are hex escapes; otherwise `x`/`u` is an identity escape. */
	private readHexEscape(): { value: string; length: number } {
		const letter = this.src[this.pos + 1];
		const rest = this.src.slice(this.pos + 2);
		const hex = letter === "x"
			? /^([0-9a-fA-F]{2})/.exec(rest)
			: /^([0-9a-fA-F]{4})/.exec(rest);
		if (!hex) return { value: letter, length: 2 };
		return { value: String.fromCharCode(parseInt(hex[1], 16)), length: 2 + hex[0].length };
	}

	private parseCharClass(): Node {
		this.pos++; // '['
		let negated = false;
		if (this.src[this.pos] === "^") {
			negated = true;
			this.pos++;
		}
		const preds: CharPred[] = [];
		let closed = false;
		while (this.pos < this.src.length) {
			if (this.src[this.pos] === "]") {
				// `]` immediately after `[` or `[^` closes an empty class in JS (non-unicode).
				this.pos++;
				closed = true;
				break;
			}
			const left = this.parseClassAtom();
			if (
				this.src[this.pos] === "-" &&
				this.src[this.pos + 1] !== "]" &&
				this.src[this.pos + 1] !== undefined
			) {
				this.pos++; // '-'
				const right = this.parseClassAtom();
				if (left.char !== undefined && right.char !== undefined) {
					if (left.char > right.char) {
						throw new SyntaxError("range out of order in character class");
					}
					preds.push(rangePred(left.char, right.char));
				} else {
					// A shorthand escape next to '-' makes '-' a literal in non-unicode JS.
					if (left.pred) preds.push(left.pred);
					else if (left.char !== undefined) preds.push(literalPred(left.char));
					preds.push(literalPred("-"));
					if (right.pred) preds.push(right.pred);
					else if (right.char !== undefined) preds.push(literalPred(right.char));
				}
			} else if (left.pred) {
				preds.push(left.pred);
			} else if (left.char !== undefined) {
				preds.push(literalPred(left.char));
			}
		}
		if (!closed) throw new SyntaxError("unterminated character class");
		const match: CharPred = (ch) => preds.some((pred) => pred(ch));
		return { kind: "char", pred: negated ? (ch) => !match(ch) : match };
	}

	private parseClassAtom(): { char?: string; pred?: CharPred } {
		const ch = this.src[this.pos];
		if (ch === "\\") {
			const next = this.src[this.pos + 1];
			if (next === undefined) throw new SyntaxError("trailing backslash");
			if (next >= "0" && next <= "9") {
				throw new SyntaxError("numeric escapes in character classes are not supported");
			}
			const shortcut = SHORTHAND[next];
			if (shortcut) {
				this.pos += 2;
				return { pred: shortcut };
			}
			const control = CONTROL_ESCAPES[next];
			if (control !== undefined) {
				this.pos += 2;
				return { char: control };
			}
			if (next === "x" || next === "u") {
				const escaped = this.readHexEscape();
				this.pos += escaped.length;
				return { char: escaped.value };
			}
			if (/[A-Za-z]/.test(next)) {
				throw new SyntaxError(`unsupported escape \\${next}`);
			}
			this.pos += 2;
			return { char: next };
		}
		this.pos++;
		return { char: ch };
	}
}

class Nfa implements SafeRegex {
	/**
	 * Epsilon closure from each state restricted to "core" states (states with char edges,
	 * assertions, or the accept state). Purely transitional epsilon states never need to be
	 * kept in the active-state set, cutting per-character work substantially.
	 */
	private readonly coreClosures: number[][];

	constructor(
		private readonly start: number,
		private readonly accept: number,
		private readonly states: State[],
	) {
		const seen = new Uint32Array(states.length);
		this.coreClosures = states.map((_, s) => {
			const mark = s + 1;
			const queue = [s];
			const core: number[] = [];
			seen[s] = mark;
			for (let i = 0; i < queue.length; i++) {
				const id = queue[i];
				const state = states[id];
				if (state.chars.length > 0 || state.asserts.length > 0 || id === accept) core.push(id);
				const eps = state.eps;
				for (let j = 0; j < eps.length; j++) {
					const to = eps[j];
					if (seen[to] !== mark) {
						seen[to] = mark;
						queue.push(to);
					}
				}
			}
			return core;
		});
	}

	test(text: string, deadlineMs?: number): boolean {
		if (deadlineMs !== undefined && Date.now() > deadlineMs) {
			throw new Error(REGEX_BUDGET_ERROR);
		}
		const folded = new Array<string>(text.length);
		for (let i = 0; i < text.length; i++) folded[i] = canonicalize(text[i]);
		const visited = new Uint32Array(this.states.length);
		const coreClosures = this.coreClosures;
		let active: number[] = [];
		let next: number[] = [];
		let stamp = 0;

		/** Add the core states reachable via epsilon edges from `s`, deduped by the current stamp. */
		const addCore = (target: number[], s: number): void => {
			const cl = coreClosures[s];
			for (let i = 0; i < cl.length; i++) {
				const u = cl[i];
				if (visited[u] !== stamp) {
					visited[u] = stamp;
					target.push(u);
				}
			}
		};

		/** Apply zero-width assertions at `pos`, growing `target` transitively. */
		const applyAsserts = (target: number[], pos: number): void => {
			for (let i = 0; i < target.length; i++) {
				const asserts = this.states[target[i]].asserts;
				for (let j = 0; j < asserts.length; j++) {
					const edge = asserts[j];
					if (edge.check(text, pos)) addCore(target, edge.to);
				}
			}
		};

		stamp++;
		addCore(active, this.start);
		applyAsserts(active, 0);
		if (visited[this.accept] === stamp) return true;
		for (let pos = 0; pos < folded.length; pos++) {
			if ((pos & 255) === 0 && deadlineMs !== undefined && Date.now() > deadlineMs) {
				throw new Error(REGEX_BUDGET_ERROR);
			}
			const ch = folded[pos];
			stamp++;
			next.length = 0;
			// Re-seed start at every position so patterns match anywhere unless anchored by ^.
			addCore(next, this.start);
			for (let k = 0; k < active.length; k++) {
				const edges = this.states[active[k]].chars;
				for (let j = 0; j < edges.length; j++) {
					const edge = edges[j];
					if (!edge.pred(ch)) continue;
					const cl = coreClosures[edge.to];
					for (let m = 0; m < cl.length; m++) {
						const u = cl[m];
						if (visited[u] !== stamp) {
							visited[u] = stamp;
							next.push(u);
						}
					}
				}
			}
			applyAsserts(next, pos + 1);
			if (visited[this.accept] === stamp) return true;
			const swap = active;
			active = next;
			next = swap;
		}
		return false;
	}
}

class Compiler {
	readonly states: State[] = [];

	state(): number {
		if (this.states.length >= MAX_STATES) {
			throw new SyntaxError(`compiled NFA exceeds ${MAX_STATES} states`);
		}
		this.states.push({ eps: [], asserts: [], chars: [] });
		return this.states.length - 1;
	}

	patch(outs: number[], to: number): void {
		for (const id of outs) this.states[id].eps.push(to);
	}

	empty(): Frag {
		const s = this.state();
		return { start: s, out: [s] };
	}

	concatFrag(a: Frag, b: Frag): Frag {
		this.patch(a.out, b.start);
		return { start: a.start, out: b.out };
	}

	altFrag(branches: Frag[]): Frag {
		const s = this.state();
		const e = this.state();
		for (const branch of branches) {
			this.states[s].eps.push(branch.start);
			this.patch(branch.out, e);
		}
		return { start: s, out: [e] };
	}

	optional(f: Frag): Frag {
		const s = this.state();
		const e = this.state();
		this.states[s].eps.push(f.start, e);
		this.patch(f.out, e);
		return { start: s, out: [e] };
	}

	star(f: Frag): Frag {
		const s = this.state();
		const e = this.state();
		this.states[s].eps.push(f.start, e);
		this.patch(f.out, s);
		return { start: s, out: [e] };
	}

	compile(node: Node): Frag {
		switch (node.kind) {
			case "char": {
				const s = this.state();
				const e = this.state();
				this.states[s].chars.push({ pred: node.pred, to: e });
				return { start: s, out: [e] };
			}
			case "assert": {
				const s = this.state();
				const e = this.state();
				this.states[s].asserts.push({ check: node.check, to: e });
				return { start: s, out: [e] };
			}
			case "concat": {
				let frag = this.empty();
				for (const item of node.items) {
					frag = this.concatFrag(frag, this.compile(item));
				}
				return frag;
			}
			case "alt": {
				return this.altFrag(node.branches.map((branch) => this.compile(branch)));
			}
			case "repeat": {
				let frag = this.empty();
				for (let i = 0; i < node.min; i++) {
					frag = this.concatFrag(frag, this.compile(node.node));
				}
				if (node.max === Infinity) {
					frag = this.concatFrag(frag, this.star(this.compile(node.node)));
				} else {
					for (let i = node.min; i < node.max; i++) {
						frag = this.concatFrag(frag, this.optional(this.compile(node.node)));
					}
				}
				return frag;
			}
		}
	}
}

const compiledCache = new Map<string, SafeRegex>();

/** Compile a case-insensitive JS regex subset into a linear-time Thompson NFA. */
export function compileSafeRegex(pattern: string): SafeRegex {
	const cached = compiledCache.get(pattern);
	if (cached) {
		// Refresh insertion order so hot patterns survive eviction (LRU, not FIFO).
		compiledCache.delete(pattern);
		compiledCache.set(pattern, cached);
		return cached;
	}
	const ast = new Parser(pattern).parse();
	const compiler = new Compiler();
	const frag = compiler.compile(ast);
	const accept = compiler.state();
	compiler.patch(frag.out, accept);
	const nfa = new Nfa(frag.start, accept, compiler.states);
	// Large NFAs are expensive to retain in memory (~220 KB per 1000 states), so only cache small ones.
	if (compiler.states.length <= MAX_CACHED_STATES) {
		if (compiledCache.size >= MAX_CACHE) {
			const oldest = compiledCache.keys().next().value;
			if (oldest !== undefined) compiledCache.delete(oldest);
		}
		compiledCache.set(pattern, nfa);
	}
	return nfa;
}

// ---------------------------------------------------------------------------
// Conservative static screen for native RegExp fast path
// ---------------------------------------------------------------------------

const NATIVE_MAX_HEAVY = 1;
const NATIVE_MAX_LIGHT_VAR = 6;
const NATIVE_MAX_LIGHT_SPAN = 32;
const NATIVE_MAX_LIGHT_MAX = 16;
const NATIVE_MAX_FIXED_GROUP_REPS = 20;
const NATIVE_MAX_GROUP_DEPTH = 32;
// Bound on cumulative bounded-quantifier choices: 96 keeps common IP patterns
// ((\d{1,3}\.){3}\d{1,3} = 3^3 * 3 = 81) native while rejecting blowups (e.g. 6^6).
const NATIVE_MAX_EXPANSION = 96;
const EXPANSION_CAP = NATIVE_MAX_EXPANSION + 1;

interface FirstSet {
	any: boolean;
	chars: Set<string>;
}

interface NativeInfo {
	first: FirstSet;
	nullable: boolean;
	fixedLength: number | undefined;
	isAssert: boolean;
	isGroup: boolean;
	hasQuant: boolean;
	hasHeavy: boolean;
	lightVar: number;
	lightSpan: number;
	heavyHere: boolean;
	heavyAtomFixed: boolean;
	variableQuant: boolean;
	/** Capped product of (max - min + 1) over bounded variable quantifiers in this subtree. */
	varChoices: number;
	/** True when this subtree contains an alternation with a nullable branch. */
	nullableAlt: boolean;
}

function emptyFirst(): FirstSet {
	return { any: false, chars: new Set() };
}

function anyFirst(): FirstSet {
	return { any: true, chars: new Set() };
}

function firstChar(ch: string): FirstSet {
	// Native /i uses ECMA-262 Canonicalize (toUpperCase), not toLowerCase: non-ASCII pairs like
	// σ/ς and β/ϐ fold to the same character under /i even though their lowercase forms differ.
	// Conservatively return `any` for non-ASCII so first-set overlap checks cannot under-approximate.
	if (ch.length !== 1 || ch.charCodeAt(0) > 127) return anyFirst();
	return { any: false, chars: new Set([ch.toLowerCase()]) };
}

function unionFirst(sets: FirstSet[]): FirstSet {
	const chars = new Set<string>();
	let any = false;
	for (const set of sets) {
		if (set.any) any = true;
		for (const ch of set.chars) chars.add(ch);
	}
	return { any, chars };
}

function firstOverlap(a: FirstSet, b: FirstSet): boolean {
	if (a.any || b.any) return true;
	for (const ch of a.chars) if (b.chars.has(ch)) return true;
	return false;
}

/** Cap variable-quantifier choice counts; any value above NATIVE_MAX_EXPANSION is equivalent. */
function capChoices(n: number): number {
	return Number.isFinite(n) ? Math.min(n, EXPANSION_CAP) : EXPANSION_CAP;
}

function mulChoices(a: number, b: number): number {
	return capChoices(a * b);
}

function powChoices(base: number, exp: number): number {
	if (base <= 1 || exp <= 0) return 1;
	if (exp > 6) return EXPANSION_CAP; // 2^7 = 128 > NATIVE_MAX_EXPANSION
	return capChoices(base ** exp);
}

function baseInfo(): NativeInfo {
	return {
		first: emptyFirst(),
		nullable: false,
		fixedLength: 0,
		isAssert: false,
		isGroup: false,
		hasQuant: false,
		hasHeavy: false,
		lightVar: 0,
		lightSpan: 0,
		heavyHere: false,
		heavyAtomFixed: false,
		variableQuant: false,
		varChoices: 1,
		nullableAlt: false,
	};
}

function assertInfo(): NativeInfo {
	return { ...baseInfo(), nullable: true, fixedLength: 0, isAssert: true };
}

function charInfo(first: FirstSet): NativeInfo {
	return { ...baseInfo(), first, fixedLength: 1 };
}

function mergeInfos(infos: NativeInfo[], overrides: Partial<NativeInfo>): NativeInfo {
	const merged = baseInfo();
	for (const info of infos) {
		merged.hasQuant ||= info.hasQuant;
		merged.hasHeavy ||= info.hasHeavy;
		merged.lightVar += info.lightVar;
		merged.lightSpan += info.lightSpan;
		merged.varChoices = mulChoices(merged.varChoices, info.varChoices);
		merged.nullableAlt ||= info.nullableAlt;
	}
	return { ...merged, ...overrides };
}

/**
 * Walk a pattern well enough to prove a native `RegExp(pattern, "i")` cannot
 * backtrack catastrophically. Anything unfamiliar returns false so the linear
 * Thompson NFA (or literal fallback) handles it instead.
 */
class NativeScreen {
	private pos = 0;
	private depth = 0;
	private unsafe = false;
	private heavyCount = 0;
	private lightVarCount = 0;
	private terminalHeavy = false;

	constructor(private readonly src: string) {}

	parse(): NativeInfo {
		const info = this.parseAlternation();
		if (this.pos !== this.src.length) this.unsafe = true;
		return info;
	}

	get isUnsafe(): boolean {
		return this.unsafe;
	}
	get heavy(): number {
		return this.heavyCount;
	}
	get lightVar(): number {
		return this.lightVarCount;
	}
	get hasTerminalHeavy(): boolean {
		return this.terminalHeavy;
	}

	private parseAlternation(): NativeInfo {
		const branches = [this.parseConcat()];
		while (this.src[this.pos] === "|") {
			this.pos++;
			branches.push(this.parseConcat());
		}
		if (branches.length > 1) {
			for (let i = 0; i < branches.length; i++) {
				for (let j = i + 1; j < branches.length; j++) {
					// Ambiguous alternation (shared possible first char) multiplies paths under repetition.
					if (firstOverlap(branches[i].first, branches[j].first)) this.unsafe = true;
				}
			}
		}
		const length = branches[0].fixedLength;
		const fixedLength =
			length !== undefined && branches.every((b) => b.fixedLength === length) ? length : undefined;
		return mergeInfos(branches, {
			first: unionFirst(branches.map((b) => b.first)),
			nullable: branches.some((b) => b.nullable),
			fixedLength,
			nullableAlt: branches.some((b) => b.nullable) || branches.some((b) => b.nullableAlt),
		});
	}

	private parseConcat(): NativeInfo {
		const items: NativeInfo[] = [];
		while (this.pos < this.src.length && this.src[this.pos] !== "|" && this.src[this.pos] !== ")") {
			items.push(this.parseQuantified());
		}
		let first = emptyFirst();
		for (const item of items) {
			first = unionFirst([first, item.first]);
			if (!item.nullable) break;
		}
		let nullable = true;
		let fixedLength: number | undefined = 0;
		for (const item of items) {
			if (!item.nullable) nullable = false;
			if (item.fixedLength === undefined) fixedLength = undefined;
			else if (fixedLength !== undefined) fixedLength += item.fixedLength;
		}
		// Adjacent variable quantifiers over overlapping characters allow polynomial backtracking.
		for (let i = 0; i + 1 < items.length; i++) {
			if (
				items[i].variableQuant &&
				items[i + 1].variableQuant &&
				firstOverlap(items[i].first, items[i + 1].first)
			) {
				this.unsafe = true;
			}
		}
		const last = items[items.length - 1];
		if (this.depth === 0 && last?.heavyHere && last.heavyAtomFixed) {
			this.terminalHeavy = true;
		}
		return mergeInfos(items, { first, nullable, fixedLength });
	}

	private parseQuantified(): NativeInfo {
		const atom = this.parseAtom();
		const quant = this.readQuantifier();
		if (!quant) return atom;
		const { min, max } = quant;
		if (this.src[this.pos] === "?") this.pos++; // Lazy modifier does not change boolean results.
		if (this.src[this.pos] === "+") {
			this.unsafe = true; // Possessive quantifiers are not supported in JS.
		}
		if (atom.isAssert) this.unsafe = true;
		// A nullable alternation inside a quantified group multiplies empty/non-empty paths per iteration.
		if (atom.isGroup && atom.nullableAlt) this.unsafe = true;
		const innerChoices = atom.varChoices;
		const fixedOuter = min === max;
		const heavyOuter = max === Infinity || max > 100;
		const lightVar = !heavyOuter && max > min;
		// Any unbounded or >100 outer repeat is heavy: even fixed-step quantified groups
		// (e.g. (?:a{2})+b) can trigger expensive native backtracking on adversarial lines.
		const heavy = heavyOuter;
		if (heavy) this.heavyCount++;
		if (lightVar) this.lightVarCount++;
		if (lightVar && max > NATIVE_MAX_LIGHT_MAX) this.unsafe = true;

		// Expansion factor: product of inner variable-quantifier choices raised to the outer repeat count.
		let expansionFactor = 1;
		if (fixedOuter) {
			expansionFactor = powChoices(innerChoices, min);
		} else if (innerChoices > 1) {
			// Unbounded or variable outer repeat over inner variable quantifiers multiplies choices.
			this.unsafe = true;
		}
		if (atom.hasQuant) {
			// A quantified group containing quantifiers is unsafe unless the outer count is a
			// small fixed number and the inner choices stay under NATIVE_MAX_EXPANSION
			// (e.g. (\d{1,3}\.){3} -> 3^3 = 27).
			if (atom.hasHeavy) this.unsafe = true;
			else if (innerChoices > 1 || atom.nullableAlt) {
				const fixedSmallOuter = fixedOuter && min <= NATIVE_MAX_FIXED_GROUP_REPS;
				if (!fixedSmallOuter || heavy || lightVar) this.unsafe = true;
				else if (expansionFactor > NATIVE_MAX_EXPANSION) this.unsafe = true;
			}
		}
		if (expansionFactor > NATIVE_MAX_EXPANSION) this.unsafe = true;
		const childSpan = atom.lightSpan * (fixedOuter ? min : 1);
		return {
			first: atom.first,
			nullable: atom.nullable || min === 0,
			fixedLength: atom.fixedLength !== undefined && fixedOuter ? atom.fixedLength * min : undefined,
			isAssert: false,
			isGroup: false,
			hasQuant: true,
			hasHeavy: atom.hasHeavy || heavy,
			lightVar: atom.lightVar + (lightVar ? 1 : 0),
			lightSpan: childSpan + (lightVar ? max - min : 0),
			heavyHere: heavy,
			heavyAtomFixed: atom.fixedLength !== undefined && !atom.hasQuant,
			variableQuant: heavy || lightVar,
			varChoices: mulChoices(
				powChoices(innerChoices, fixedOuter ? min : 1),
				lightVar ? max - min + 1 : 1,
			),
			nullableAlt: atom.nullableAlt,
		};
	}

	private readQuantifier(): { min: number; max: number } | undefined {
		const ch = this.src[this.pos];
		if (ch === "*") {
			this.pos++;
			return { min: 0, max: Infinity };
		}
		if (ch === "+") {
			this.pos++;
			return { min: 1, max: Infinity };
		}
		if (ch === "?") {
			this.pos++;
			return { min: 0, max: 1 };
		}
		if (ch === "{") {
			const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos));
			if (!m) return undefined;
			const min = Number(m[1]);
			const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
			// Symmetric with the Parser's MAX_REPEAT cap (unbounded max = Infinity is allowed):
			// huge finite brace counts are routed to the NFA (which rejects them into literal
			// fallback) instead of V8's native RegExp.
			if (max < min || min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) {
				this.unsafe = true;
				return undefined;
			}
			this.pos += m[0].length;
			return { min, max };
		}
		return undefined;
	}

	private parseAtom(): NativeInfo {
		const ch = this.src[this.pos];
		if (ch === undefined) {
			this.unsafe = true;
			return baseInfo();
		}
		if (ch === "^" || ch === "$") {
			this.pos++;
			return assertInfo();
		}
		if (ch === ".") {
			this.pos++;
			return charInfo(anyFirst());
		}
		if (ch === "\\") return this.parseEscape();
		if (ch === "[") return this.parseClass();
		if (ch === "(") return this.parseGroup();
		if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
			this.unsafe = true;
			this.pos++;
			return baseInfo();
		}
		this.pos++;
		return charInfo(firstChar(ch));
	}

	private parseGroup(): NativeInfo {
		this.pos++; // '('
		this.depth++;
		if (this.depth > NATIVE_MAX_GROUP_DEPTH) this.unsafe = true;
		if (this.src[this.pos] === "?") {
			if (this.src[this.pos + 1] !== ":") {
				this.unsafe = true; // Lookaround, named group, or inline flags.
			} else {
				this.pos += 2;
			}
		}
		const inner = this.parseAlternation();
		if (this.src[this.pos] !== ")") this.unsafe = true;
		else this.pos++;
		this.depth--;
		return { ...inner, isAssert: false, isGroup: true, heavyHere: false, variableQuant: false };
	}

	/** `backslashPos` is the index of the leading `\`; unlike Parser, `this.pos` sits on the escape letter. */
	private readHexEscape(backslashPos: number): { value: string; length: number } {
		const letter = this.src[backslashPos + 1];
		const rest = this.src.slice(backslashPos + 2);
		const hex = letter === "x"
			? /^([0-9a-fA-F]{2})/.exec(rest)
			: /^([0-9a-fA-F]{4})/.exec(rest);
		if (!hex) return { value: letter, length: 2 };
		return { value: String.fromCharCode(parseInt(hex[1], 16)), length: 2 + hex[0].length };
	}

	private parseEscape(): NativeInfo {
		this.pos++; // '\'
		const ch = this.src[this.pos];
		if (ch === undefined) {
			this.unsafe = true;
			return baseInfo();
		}
		if (ch >= "1" && ch <= "9") {
			this.unsafe = true; // Backreference.
			this.pos++;
			return baseInfo();
		}
		if (ch === "b" || ch === "B") {
			this.pos++;
			return assertInfo();
		}
		if (ch === "k" || ch === "p" || ch === "P") {
			this.unsafe = true; // Named backreference or property escape.
			this.pos++;
			return baseInfo();
		}
		if (SHORTHAND[ch]) {
			this.pos++;
			return charInfo(anyFirst());
		}
		if (CONTROL_ESCAPES[ch] !== undefined) {
			this.pos++;
			return charInfo(firstChar(CONTROL_ESCAPES[ch]));
		}
		if (ch === "0") {
			const next = this.src[this.pos + 1];
			if (next >= "0" && next <= "9") {
				this.unsafe = true;
				return baseInfo();
			}
			this.pos++;
			return charInfo(firstChar("\0"));
		}
		if (ch === "x" || ch === "u") {
			const escaped = this.readHexEscape(this.pos - 1);
			if (!escaped) return baseInfo();
			// `this.pos` sits on the escape letter, while `escaped.length` is measured
			// from the backslash, so advance from the backslash index.
			this.pos = this.pos - 1 + escaped.length;
			return charInfo(firstChar(escaped.value));
		}
		if (/[A-Za-z0-9]/.test(ch)) {
			this.unsafe = true;
			this.pos++;
			return baseInfo();
		}
		this.pos++;
		return charInfo(firstChar(ch));
	}

	private parseClass(): NativeInfo {
		this.pos++; // '['
		let negated = false;
		if (this.src[this.pos] === "^") {
			negated = true;
			this.pos++;
		}
		const chars = new Set<string>();
		let any = false;
		let hasRange = false;
		let hasNonAscii = false;
		let closed = false;
		while (this.pos < this.src.length) {
			if (this.src[this.pos] === "]") {
				// `]` immediately after `[` or `[^` closes an empty class in JS (non-unicode).
				this.pos++;
				closed = true;
				break;
			}
			const left = this.parseClassAtom();
			if (left.any) any = true;
			if (left.char !== undefined) {
				if (left.char.charCodeAt(0) > 127) hasNonAscii = true;
				chars.add(left.char.toLowerCase());
			}
			if (
				this.src[this.pos] === "-" &&
				this.src[this.pos + 1] !== "]" &&
				this.src[this.pos + 1] !== undefined
			) {
				hasRange = true;
				this.pos++; // '-'
				const right = this.parseClassAtom();
				if (right.any) any = true;
				if (right.char !== undefined && right.char.charCodeAt(0) > 127) hasNonAscii = true;
				if (left.char !== undefined && right.char !== undefined) {
					if (left.char > right.char) this.unsafe = true;
				} else {
					chars.add("-");
					if (right.char !== undefined) chars.add(right.char.toLowerCase());
				}
			} else if (left.char !== undefined) {
				chars.add(left.char.toLowerCase());
			}
		}
		if (!closed) this.unsafe = true;
		// JS non-unicode /i canonicalization (and Annex B range quirks) make exact first
		// sets for ranges and non-ASCII atoms unsound: over-approximate to `any` so overlap
		// detection can never falsely conclude two classes are disjoint.
		return charInfo(negated || any || hasRange || hasNonAscii ? anyFirst() : { any: false, chars });
	}

	private parseClassAtom(): { char?: string; any: boolean } {
		const ch = this.src[this.pos];
		if (ch === "\\") {
			const next = this.src[this.pos + 1];
			if (next === undefined) {
				this.unsafe = true;
				return { any: false };
			}
			if (SHORTHAND[next]) {
				this.pos += 2;
				return { any: true };
			}
			if (CONTROL_ESCAPES[next] !== undefined) {
				this.pos += 2;
				return { char: CONTROL_ESCAPES[next], any: false };
			}
			if (next === "x" || next === "u") {
				const escaped = this.readHexEscape(this.pos);
				if (!escaped) return { any: false };
				this.pos += escaped.length;
				return { char: escaped.value, any: false };
			}
			if (/[A-Za-z0-9]/.test(next)) {
				this.unsafe = true;
				this.pos += 2;
				return { any: false };
			}
			this.pos += 2;
			return { char: next, any: false };
		}
		this.pos++;
		return { char: ch, any: false };
	}
}

/**
 * Conservative static screen approving native `RegExp(pattern, "i")` only when
 * catastrophic backtracking is impossible. Patterns that do not pass go to the
 * linear-time Thompson NFA in `compileSafeRegex` (or literal fallback).
 */
export function isNativeSafeRegex(pattern: string): boolean {
	if (pattern.length === 0) return true;
	try {
		new RegExp(pattern, "i");
	} catch {
		return false;
	}
	const screen = new NativeScreen(pattern);
	const info = screen.parse();
	if (
		screen.isUnsafe ||
		screen.heavy > NATIVE_MAX_HEAVY ||
		screen.lightVar > NATIVE_MAX_LIGHT_VAR ||
		info.lightSpan > NATIVE_MAX_LIGHT_SPAN ||
		info.varChoices > NATIVE_MAX_EXPANSION
	) {
		return false;
	}
	if (screen.heavy > 0) {
		// Every alternative containing a heavy quantifier must be anchored or have a
		// proven linear terminal-heavy suffix; top-level alternation is no exemption.
		const anchored = pattern.startsWith("^");
		if (!anchored && !screen.hasTerminalHeavy) return false;
	}
	return true;
}

function isPrintableAscii(ch: string): boolean {
	const cp = ch.charCodeAt(0);
	return cp >= 0x20 && cp <= 0x7e;
}

/** Split a pattern on top-level `|`, respecting escapes, classes, and groups. */
function splitTopLevelAlternatives(pattern: string): string[] {
	const branches: string[] = [];
	let start = 0;
	let depth = 0;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "[") {
			i++;
			while (i < pattern.length && pattern[i] !== "]") {
				if (pattern[i] === "\\") i++;
				i++;
			}
			continue;
		}
		if (ch === "(") {
			depth++;
			continue;
		}
		if (ch === ")") {
			if (depth > 0) depth--;
			continue;
		}
		if (ch === "|" && depth === 0) {
			branches.push(pattern.slice(start, i));
			start = i + 1;
		}
	}
	branches.push(pattern.slice(start));
	return branches;
}

/**
 * Extract a mandatory ASCII literal substring from one alternative. Only top-level
 * literal runs outside groups/classes and before any quantifier are considered, so
 * a match of the alternative always contains this substring (ignoring ASCII case).
 */
function mandatoryLiteral(pattern: string): string | undefined {
	let best = "";
	let run = "";
	const flush = (): void => {
		if (run.length > best.length) best = run;
		run = "";
	};
	let depth = 0;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		// Handle escapes and character classes at EVERY depth before counting parens, so
		// escaped `\)` and `[)]` inside optional groups never corrupt the group depth.
		if (ch === "\\") {
			const next = pattern[i + 1];
			if (depth === 0) {
				if (next !== undefined && !/[A-Za-z0-9]/.test(next) && isPrintableAscii(next)) {
					run += next.toLowerCase();
				} else {
					flush();
				}
			}
			i++;
			continue;
		}
		if (ch === "[") {
			flush();
			// Skip the whole character class (including escaped `]`).
			i++;
			while (i < pattern.length && pattern[i] !== "]") {
				if (pattern[i] === "\\") i++;
				i++;
			}
			continue;
		}
		if (ch === "(") {
			// Count every opening paren, including nested groups inside another group, so
			// only genuinely top-level literal runs are collected.
			flush();
			depth++;
			continue;
		}
		if (ch === ")") {
			flush();
			if (depth > 0) depth--;
			continue;
		}
		if (depth > 0) continue;
		if (ch === "|") return undefined;
		if (ch === "{") {
			const m = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i));
			if (m) {
				// The preceding literal atom is quantified and therefore not mandatory.
				if (run.length > 0) run = run.slice(0, -1);
				flush();
				i += m[0].length - 1;
				continue;
			}
		}
		if (ch === "*" || ch === "+" || ch === "?") {
			// The preceding literal atom is quantified and therefore not mandatory.
			if (run.length > 0) run = run.slice(0, -1);
			flush();
			continue;
		}
		if (isPrintableAscii(ch) && !/[\\^$.|[\]{}]/.test(ch)) {
			run += ch.toLowerCase();
		} else {
			flush();
		}
	}
	flush();
	return best.length >= 3 ? best : undefined;
}

/**
 * Extract a sound disjunction of mandatory ASCII literal substrings for SQL prefiltering:
 * every match of `pattern` contains at least one of them (ignoring ASCII case), so the
 * prefilter can never produce a false negative. Top-level alternations are supported when
 * EVERY branch yields a mandatory literal of at least 3 chars (e.g. `ERROR|WARN|FAIL`).
 */
export function requiredLiterals(pattern: string): string[] | undefined {
	// Soundness needs only a valid JS regex, not native-screen approval: mandatory top-level
	// literal runs hold for NFA-evaluated patterns too (e.g. overlapping alternation `NEEDLE|NOPE`).
	try {
		new RegExp(pattern, "i");
	} catch {
		return undefined;
	}
	// Hex/unicode escapes can consume 2 or 4 hex digits (or be identity escapes); skipping
	// only `\` + 1 char would treat following hex/braces as mandatory literal text and cause
	// SQL prefilter false negatives (e.g. `\u0041bc` matching "Abc").
	if (/\\[xu]/.test(pattern)) return undefined;
	const branches = splitTopLevelAlternatives(pattern);
	const literals: string[] = [];
	for (const branch of branches) {
		const lit = mandatoryLiteral(branch);
		if (lit === undefined) return undefined;
		literals.push(lit);
	}
	return literals.length > 0 ? [...new Set(literals)] : undefined;
}

/** Backward-compatible single mandatory ASCII literal; alternations still disable it. */
export function requiredLiteral(pattern: string): string | undefined {
	if (splitTopLevelAlternatives(pattern).length > 1) return undefined;
	return requiredLiterals(pattern)?.[0];
}
