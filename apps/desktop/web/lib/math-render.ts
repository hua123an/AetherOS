/**
 * Lightweight, zero-dependency LaTeX -> native MathML compiler for Chromium/Electron.
 * Chromium 109+ (Electron 39 runs Chromium 134+) natively renders MathML `<math>`
 * with crisp fractions, roots, matrices, integrals, sums, superscripts, and scripts.
 */

const GREEK_AND_SYMBOLS: Record<string, string> = {
	alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
	zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
	lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ",
	rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
	phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
	Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
	Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
	infty: "∞", partial: "∂", nabla: "∇", forall: "∀", exists: "∃",
	nexists: "∄", emptyset: "∅", varnothing: "∅", hbar: "ℏ", ell: "ℓ",
	Re: "ℜ", Im: "ℑ", aleph: "ℵ", wp: "℘",
	times: "×", div: "÷", pm: "±", mp: "∓", cdot: "⋅", ast: "∗", star: "⋆",
	circ: "∘", bullet: "•", oplus: "⊕", otimes: "⊗", odot: "⊙",
	le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠",
	approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
	ll: "≪", gg: "≫", prec: "≺", succ: "≻",
	in: "∈", notin: "∉", ni: "∋", subset: "⊂", supset: "⊃",
	subseteq: "⊆", supseteq: "⊇", cup: "∪", cap: "∩", setminus: "∖",
	land: "∧", lor: "∨", lnot: "¬", neg: "¬", top: "⊤", bot: "⊥",
	to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔",
	Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", iff: "⇔",
	implies: "⇒", mapsto: "↦", uparrow: "↑", downarrow: "↓",
	sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
	bigcup: "⋃", bigcap: "⋂", bigoplus: "⨁", bigotimes: "bigotimes",
	ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱", dots: "…",
	angle: "∠", triangle: "△", perp: "⊥", parallel: "∥", degree: "°",
	prime: "′", quad: "\u2001", qquad: "\u2001\u2001", ",": "\u2009", ";": "\u2005", ":": "\u2005", "!": "",
	"{": "{", "}": "}", "%": "%", "$": "$", "&": "&", "#": "#", "_": "_",
	langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋",
	lvert: "|", rvert: "|", lVert: "‖", rVert: "‖", "|": "‖",
};

const BIG_OPERATORS = new Set(["sum", "prod", "coprod", "int", "iint", "iiint", "oint", "bigcup", "bigcap", "lim", "max", "min", "sup", "inf", "argmax", "argmin"]);
const NAMED_FUNCTIONS = new Set([
	"sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
	"sinh", "cosh", "tanh", "log", "ln", "exp", "lim", "sup", "inf", "max",
	"min", "det", "dim", "ker", "gcd", "lcm", "deg", "Pr", "mod", "bmod", "pmod", "arg", "argmax", "argmin",
]);

function escXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * Guard against false-positive inline math on currency ranges like
 * `$1.38/$3.00`, `$0 / $250 / $500`, `$100 and $200`.
 */
export function isSafeInlineMathBody(rawBody: string): boolean {
	const body = rawBody.trim();
	if (!body) return false;
	// Leading or trailing whitespace right inside $ ... $ is not standard inline math.
	if (/^\s|\s$/.test(rawBody)) return false;
	// Plain currency/price fragments between two dollar signs: e.g. `1.38/` or `0 / ` or `100 and `
	if (/^\d[\d.,]*\s*[KkMmBb]?\s*([\/,，、\-–—]|and|to|or|与|和|到|至)\b/i.test(body)) return false;
	if (/^\d[\d.,]*\s*[KkMmBb]?\/$/.test(body)) return false;
	// Purely numeric without any math structure is almost always currency (`$100` ... `$200`).
	if (/^\d[\d.,]*$/.test(body)) return false;
	// Contains CJK prose without LaTeX commands -> almost certainly prose between two prices.
	if (/[\u4e00-\u9fff]/.test(body) && !/\\(text|mathrm|mathbf)\{/.test(body)) return false;
	// Must contain at least one math indicator (LaTeX command, operator, script, letter/variable, parens).
	return /[\\^_=+\-*<>|()[\]{}]|[A-Za-z]/.test(body);
}

class Parser {
	private pos = 0;
	private readonly src: string;
	private readonly display: boolean;
	constructor(src: string, display: boolean) {
		this.src = src;
		this.display = display;
	}

	private skipSpaces(): void {
		while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) this.pos += 1;
	}

	private peek(): string {
		return this.src[this.pos] ?? "";
	}

	parseSequence(stopTokens: string[] = []): string {
		const parts: string[] = [];
		while (this.pos < this.src.length) {
			this.skipSpaces();
			if (this.pos >= this.src.length) break;
			if (stopTokens.some((tok) => this.src.startsWith(tok, this.pos))) break;
			const node = this.parseScriptedAtom();
			if (node) parts.push(node);
		}
		if (parts.length === 0) return "<mrow></mrow>";
		if (parts.length === 1) return parts[0]!;
		return `<mrow>${parts.join("")}</mrow>`;
	}

	private parseScriptedAtom(): string {
		this.skipSpaces();
		if (this.pos >= this.src.length) return "";
		const startPos = this.pos;
		const { ml: base, isBigOp } = this.parseAtom();
		if (this.pos === startPos) {
			this.pos += 1;
			return `<mo>${escXml(this.src[startPos]!)}</mo>`;
		}

		let sub: string | null = null;
		let sup: string | null = null;
		while (this.pos < this.src.length) {
			this.skipSpaces();
			const ch = this.peek();
			if (ch === "_" && sub === null) {
				this.pos += 1;
				sub = this.parseGroupOrAtom();
			} else if (ch === "^" && sup === null) {
				this.pos += 1;
				sup = this.parseGroupOrAtom();
			} else if (ch === "'") {
				let primes = "";
				while (this.peek() === "'") { primes += "′"; this.pos += 1; }
				sup = sup ? `<mrow>${sup}<mo>${primes}</mo></mrow>` : `<mo>${primes}</mo>`;
			} else {
				break;
			}
		}

		const useUnderOver = isBigOp && this.display;
		if (sub && sup) {
			return useUnderOver
				? `<munderover>${base}${sub}${sup}</munderover>`
				: `<msubsup>${base}${sub}${sup}</msubsup>`;
		}
		if (sub) return useUnderOver ? `<munder>${base}${sub}</munder>` : `<msub>${base}${sub}</msub>`;
		if (sup) return useUnderOver ? `<mover>${base}${sup}</mover>` : `<msup>${base}${sup}</msup>`;
		return base;
	}

	private parseGroupOrAtom(): string {
		this.skipSpaces();
		if (this.peek() === "{") {
			this.pos += 1;
			const inner = this.parseSequence(["}"]);
			if (this.peek() === "}") this.pos += 1;
			return inner;
		}
		return this.parseAtom().ml;
	}

	private parseBracketArg(): string | null {
		this.skipSpaces();
		if (this.peek() !== "[") return null;
		this.pos += 1;
		const inner = this.parseSequence(["]"]);
		if (this.peek() === "]") this.pos += 1;
		return inner;
	}

	private readBraceText(): string {
		this.skipSpaces();
		if (this.peek() !== "{") return "";
		this.pos += 1;
		let depth = 1;
		let out = "";
		while (this.pos < this.src.length && depth > 0) {
			const ch = this.src[this.pos]!;
			this.pos += 1;
			if (ch === "{") depth += 1;
			else if (ch === "}") {
				depth -= 1;
				if (depth === 0) break;
			}
			out += ch;
		}
		return out;
	}

	private parseAtom(): { ml: string; isBigOp?: boolean } {
		this.skipSpaces();
		const ch = this.peek();
		if (!ch) return { ml: "" };

		if (ch === "{") {
			this.pos += 1;
			const inner = this.parseSequence(["}"]);
			if (this.peek() === "}") this.pos += 1;
			return { ml: inner };
		}

		if (ch === "\\") {
			return this.parseCommand();
		}

		if (/[0-9]/.test(ch)) {
			const m = /^[0-9]+(?:\.[0-9]+)?/.exec(this.src.slice(this.pos));
			if (m) {
				this.pos += m[0].length;
				return { ml: `<mn>${escXml(m[0])}</mn>` };
			}
		}

		if (/[A-Za-z]/.test(ch)) {
			this.pos += 1;
			return { ml: `<mi>${escXml(ch)}</mi>` };
		}

		this.pos += 1;
		if (ch === "-") return { ml: "<mo>−</mo>" };
		return { ml: `<mo>${escXml(ch)}</mo>` };
	}

	private parseCommand(): { ml: string; isBigOp?: boolean } {
		this.pos += 1; // skip '\'
		if (this.pos >= this.src.length) return { ml: "" };
		const first = this.src[this.pos]!;
		let cmd = "";
		if (/[A-Za-z]/.test(first)) {
			while (this.pos < this.src.length && /[A-Za-z]/.test(this.src[this.pos]!)) {
				cmd += this.src[this.pos]!;
				this.pos += 1;
			}
		} else {
			cmd = first;
			this.pos += 1;
		}

		if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
			const num = this.parseGroupOrAtom();
			const den = this.parseGroupOrAtom();
			return { ml: `<mfrac>${num}${den}</mfrac>` };
		}
		if (cmd === "sqrt") {
			const root = this.parseBracketArg();
			const body = this.parseGroupOrAtom();
			return { ml: root ? `<mroot>${body}${root}</mroot>` : `<msqrt>${body}</msqrt>` };
		}
		if (cmd === "text" || cmd === "textrm" || cmd === "mbox") {
			const raw = this.readBraceText();
			return { ml: `<mtext>${escXml(raw)}</mtext>` };
		}
		if (cmd === "mathrm" || cmd === "operatorname") {
			const raw = this.readBraceText();
			return { ml: `<mi mathvariant="normal">${escXml(raw)}</mi>` };
		}
		if (cmd === "mathbf" || cmd === "boldsymbol" || cmd === "bm") {
			const inner = this.parseGroupOrAtom();
			return { ml: `<mstyle mathvariant="bold">${inner}</mstyle>` };
		}
		if (cmd === "mathbb") {
			const raw = this.readBraceText();
			const bbMap: Record<string, string> = { R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ", E: "𝔼", P: "ℙ" };
			const mapped = raw.split("").map((c) => bbMap[c] ?? c).join("");
			return { ml: `<mi>${escXml(mapped)}</mi>` };
		}
		if (cmd === "hat" || cmd === "bar" || cmd === "overline" || cmd === "vec" || cmd === "tilde" || cmd === "dot") {
			const accentMap: Record<string, string> = { hat: "^", bar: "¯", overline: "¯", vec: "→", tilde: "~", dot: "˙" };
			const body = this.parseGroupOrAtom();
			return { ml: `<mover accent="true">${body}<mo>${accentMap[cmd]}</mo></mover>` };
		}
		if (cmd === "left" || cmd === "right") {
			this.skipSpaces();
			if (this.peek() === ".") {
				this.pos += 1;
				return { ml: "" };
			}
			if (this.peek() === "\\") {
				const sym = this.parseCommand();
				return sym;
			}
			const delim = this.src[this.pos] ?? "";
			this.pos += 1;
			return { ml: `<mo stretchy="true">${escXml(delim)}</mo>` };
		}
		if (cmd === "begin") {
			const env = this.readBraceText();
			return { ml: this.parseEnvironment(env) };
		}
		if (cmd === "limits" || cmd === "nolimits" || cmd === "displaystyle" || cmd === "textstyle") {
			return { ml: "" };
		}
		if (NAMED_FUNCTIONS.has(cmd)) {
			return { ml: `<mi mathvariant="normal">${escXml(cmd)}</mi>`, isBigOp: BIG_OPERATORS.has(cmd) };
		}
		if (cmd in GREEK_AND_SYMBOLS) {
			const sym = GREEK_AND_SYMBOLS[cmd]!;
			if (!sym) return { ml: "" };
			const isGreek = /^[α-ωΑ-Ωϵεϑϖϱςϕφℏℓℜℑℵ℘]$/.test(sym);
			return {
				ml: isGreek ? `<mi>${escXml(sym)}</mi>` : `<mo>${escXml(sym)}</mo>`,
				isBigOp: BIG_OPERATORS.has(cmd),
			};
		}
		if (cmd === "\\") return { ml: "" };
		return { ml: `<mi>${escXml(cmd)}</mi>` };
	}

	private parseEnvironment(env: string): string {
		const endMarker = `\\end{${env}}`;
		const endIdx = this.src.indexOf(endMarker, this.pos);
		const body = endIdx >= 0 ? this.src.slice(this.pos, endIdx) : this.src.slice(this.pos);
		this.pos = endIdx >= 0 ? endIdx + endMarker.length : this.src.length;

		const rows = body
			.split(/\\\\/)
			.map((row) => row.trim())
			.filter((row) => row.length > 0)
			.map((row) => {
				const cells = row
					.split("&")
					.map((cell) => `<mtd>${new Parser(cell.trim(), false).parseSequence()}</mtd>`)
					.join("");
				return `<mtr>${cells}</mtr>`;
			})
			.join("");

		const table = `<mtable>${rows}</mtable>`;
		if (env === "pmatrix") return `<mrow><mo stretchy="true">(</mo>${table}<mo stretchy="true">)</mo></mrow>`;
		if (env === "bmatrix") return `<mrow><mo stretchy="true">[</mo>${table}<mo stretchy="true">]</mo></mrow>`;
		if (env === "Bmatrix") return `<mrow><mo stretchy="true">{</mo>${table}<mo stretchy="true">}</mo></mrow>`;
		if (env === "vmatrix") return `<mrow><mo stretchy="true">|</mo>${table}<mo stretchy="true">|</mo></mrow>`;
		if (env === "cases") return `<mrow><mo stretchy="true">{</mo>${table}</mrow>`;
		return table;
	}
}

export function latexToMathML(latex: string, display = false): string {
	const cleaned = latex.trim();
	const body = new Parser(cleaned, display).parseSequence();
	return `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${display ? "block" : "inline"}">${body}</math>`;
}
