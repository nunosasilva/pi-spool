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
	(ch >= "a" && ch <= "z") || isDigit(ch) || ch === "_";

const SHORTHAND: Record<string, CharPred> = {
	d: isDigit,
	D: (ch) => !isDigit(ch),
	w: isWordChar,
	W: (ch) => !isWordChar(ch),
	s: (ch) => WHITESPACE.has(ch),
	S: (ch) => !WHITESPACE.has(ch),
};

function literalPred(ch: string): CharPred {
	const folded = ch.toLowerCase();
	return (c) => c === folded;
}

function rangePred(lo: string, hi: string): CharPred {
	const loFold = lo.toLowerCase();
	const hiFold = hi.toLowerCase();
	const loUpper = lo.toUpperCase();
	const hiUpper = hi.toUpperCase();
	// Input is lowercased; checking folded, original, and upper bounds reproduces
	// JS /i case-insensitivity (including odd ranges like [A-z]) without expansions.
	return (ch) =>
		(loFold <= ch && ch <= hiFold) ||
		(lo <= ch && ch <= hi) ||
		(loUpper <= ch && ch <= hiUpper);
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
		return { kind: "char", pred: literalPred(ch.toLowerCase()) };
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
		return { kind: "char", pred: literalPred(ch.toLowerCase()) };
	}

	private readHexEscape(): { value: string; length: number } {
		const rest = this.src.slice(this.pos + 2);
		const hex = this.src[this.pos + 1] === "x"
			? /^([0-9a-fA-F]{2})/.exec(rest)
			: /^(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/.exec(rest);
		if (!hex) throw new SyntaxError("invalid hex escape");
		const value = String.fromCharCode(parseInt(hex[1] ?? hex[2], 16));
		return { value, length: 2 + hex[0].length };
	}

	private parseCharClass(): Node {
		this.pos++; // '['
		let negated = false;
		if (this.src[this.pos] === "^") {
			negated = true;
			this.pos++;
		}
		const preds: CharPred[] = [];
		let first = true;
		let closed = false;
		while (this.pos < this.src.length) {
			if (this.src[this.pos] === "]") {
				// A leading `]` is literal only when a later `]` closes the class (JS Annex B).
				// `[]` and `[^]` are empty classes.
				if (!first || this.src.indexOf("]", this.pos + 1) === -1) {
					this.pos++;
					closed = true;
					break;
				}
			}
			first = false;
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
					preds.push(literalPred("-"));
					if (right.pred) preds.push(right.pred);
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
	constructor(
		private readonly start: number,
		private readonly accept: number,
		private readonly states: State[],
	) {}

	test(text: string, deadlineMs?: number): boolean {
		if (deadlineMs !== undefined && Date.now() > deadlineMs) {
			throw new Error(REGEX_BUDGET_ERROR);
		}
		const input = text.toLowerCase();
		const visited = new Uint32Array(this.states.length);
		const stack: number[] = [];
		let stamp = 0;

		/** Epsilon + zero-width assertion closure at `pos`, with a visited stamp to stop epsilon cycles. */
		const closure = (seeds: number[], pos: number): number[] => {
			stamp++;
			stack.length = 0;
			const result: number[] = [];
			for (const s of seeds) {
				if (visited[s] !== stamp) {
					visited[s] = stamp;
					stack.push(s);
				}
			}
			while (stack.length > 0) {
				const id = stack.pop()!;
				result.push(id);
				const state = this.states[id];
				for (const to of state.eps) {
					if (visited[to] !== stamp) {
						visited[to] = stamp;
						stack.push(to);
					}
				}
				for (const edge of state.asserts) {
					if (edge.check(input, pos) && visited[edge.to] !== stamp) {
						visited[edge.to] = stamp;
						stack.push(edge.to);
					}
				}
			}
			return result;
		};

		let active = closure([this.start], 0);
		if (visited[this.accept] === stamp) return true;
		for (let pos = 0; pos < input.length; pos++) {
			if ((pos & 255) === 0 && deadlineMs !== undefined && Date.now() > deadlineMs) {
				throw new Error(REGEX_BUDGET_ERROR);
			}
			const ch = input[pos];
			// Re-seed start at every position so patterns match anywhere unless anchored by ^.
			const nextSeeds: number[] = [this.start];
			for (const id of active) {
				for (const edge of this.states[id].chars) {
					if (edge.pred(ch)) nextSeeds.push(edge.to);
				}
			}
			active = closure(nextSeeds, pos + 1);
			if (visited[this.accept] === stamp) return true;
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
	if (cached) return cached;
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
