export type HighlightTokenKind =
	| "plain"
	| "comment"
	| "string"
	| "number"
	| "keyword"
	| "type"
	| "fn"
	| "attr"
	| "diff-add"
	| "diff-del"
	| "diff-hunk";

export interface HighlightToken {
	kind: HighlightTokenKind;
	text: string;
}

const JS_KEYWORDS = new Set([
	"async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
	"delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function",
	"if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "of",
	"private", "protected", "public", "readonly", "return", "static", "super", "switch", "this",
	"throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "with", "yield", "as",
]);

const PY_KEYWORDS = new Set([
	"and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
	"else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is",
	"lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while",
	"with", "yield", "match", "case", "self",
]);

const RUST_GO_KEYWORDS = new Set([
	"as", "async", "await", "break", "chan", "const", "continue", "crate", "defer", "else", "enum",
	"extern", "fallthrough", "false", "fn", "for", "func", "go", "goto", "if", "impl", "import",
	"in", "interface", "let", "loop", "map", "match", "mod", "move", "mut", "nil", "package", "pub",
	"range", "ref", "return", "select", "self", "Self", "static", "struct", "super", "switch",
	"trait", "true", "type", "unsafe", "use", "var", "where", "while",
]);

const SHELL_KEYWORDS = new Set([
	"if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac",
	"function", "return", "exit", "export", "local", "set", "unset", "source", "echo", "printf",
	"cd", "pwd", "ls", "rm", "mv", "cp", "mkdir", "cat", "grep", "rg", "sed", "awk", "find", "curl",
	"git", "yarn", "npm", "pnpm", "node", "python3", "docker", "sudo", "true", "false",
]);

const SQL_KEYWORDS = new Set([
	"SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
	"TABLE", "INDEX", "IF", "NOT", "EXISTS", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER",
	"ON", "AS", "AND", "OR", "IN", "IS", "NULL", "ORDER", "BY", "GROUP", "HAVING", "LIMIT",
	"OFFSET", "UNION", "ALL", "DISTINCT", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "BEGIN",
	"COMMIT", "ROLLBACK", "PRAGMA", "DESC", "ASC", "CASE", "WHEN", "THEN", "ELSE", "END", "COUNT",
]);

function normalizeLang(lang?: string): string {
	const raw = (lang ?? "").trim().toLowerCase();
	if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(raw)) return "js";
	if (["py", "python"].includes(raw)) return "py";
	if (["rs", "rust", "go", "golang"].includes(raw)) return "rustgo";
	if (["sh", "bash", "zsh", "shell", "fish", "console"].includes(raw)) return "sh";
	if (["json", "jsonc"].includes(raw)) return "json";
	if (["css", "scss", "less"].includes(raw)) return "css";
	if (["html", "htm", "xml", "svg"].includes(raw)) return "html";
	if (["sql", "sqlite", "postgres", "postgresql", "mysql"].includes(raw)) return "sql";
	if (["yml", "yaml"].includes(raw)) return "yaml";
	if (["diff", "patch"].includes(raw)) return "diff";
	return raw;
}

function keywordsFor(lang: string): Set<string> | null {
	if (lang === "js") return JS_KEYWORDS;
	if (lang === "py") return PY_KEYWORDS;
	if (lang === "rustgo") return RUST_GO_KEYWORDS;
	if (lang === "sh") return SHELL_KEYWORDS;
	if (lang === "sql") return SQL_KEYWORDS;
	return null;
}

/** Fast, zero-dependency syntax tokenizer for a single code line. */
export function highlightCodeLine(line: string, rawLang?: string): HighlightToken[] {
	const lang = normalizeLang(rawLang);
	if (!line) return [{ kind: "plain", text: "" }];

	if (lang === "diff") {
		if (line.startsWith("@@")) return [{ kind: "diff-hunk", text: line }];
		if (line.startsWith("+") && !line.startsWith("+++")) return [{ kind: "diff-add", text: line }];
		if (line.startsWith("-") && !line.startsWith("---")) return [{ kind: "diff-del", text: line }];
		return [{ kind: "plain", text: line }];
	}

	if (lang === "yaml") {
		const trimmed = line.trimStart();
		if (trimmed.startsWith("#")) return [{ kind: "comment", text: line }];
		const m = /^(\s*-?\s*)([A-Za-z0-9_.-]+)(:\s*)(.*)$/.exec(line);
		if (m) {
			const tokens: HighlightToken[] = [];
			if (m[1]) tokens.push({ kind: "plain", text: m[1] });
			tokens.push({ kind: "attr", text: m[2]! });
			tokens.push({ kind: "plain", text: m[3]! });
			if (m[4]) tokens.push(...highlightCodeLine(m[4], "json"));
			return tokens;
		}
	}

	if (lang === "html") {
		const tokens: HighlightToken[] = [];
		const re = /(<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|\s[A-Za-z_:][\w:.-]*(?==)|"[^"]*"|'[^']*'|\/?>)/g;
		let last = 0;
		for (let m = re.exec(line); m !== null; m = re.exec(line)) {
			if (m.index > last) tokens.push({ kind: "plain", text: line.slice(last, m.index) });
			const tok = m[0];
			if (tok.startsWith("<!--")) tokens.push({ kind: "comment", text: tok });
			else if (tok.startsWith("<")) tokens.push({ kind: "keyword", text: tok });
			else if (tok.startsWith('"') || tok.startsWith("'")) tokens.push({ kind: "string", text: tok });
			else if (tok === ">" || tok === "/>") tokens.push({ kind: "keyword", text: tok });
			else tokens.push({ kind: "attr", text: tok });
			last = m.index + tok.length;
		}
		if (last < line.length) tokens.push({ kind: "plain", text: line.slice(last) });
		return tokens;
	}

	const keywords = keywordsFor(lang);
	const hashComments = lang === "py" || lang === "sh" || lang === "yaml";
	const dashComments = lang === "sql";
	const slashComments = lang === "js" || lang === "rustgo" || lang === "css" || lang === "json" || !lang;

	const tokens: HighlightToken[] = [];
	let i = 0;
	const push = (kind: HighlightTokenKind, text: string) => {
		if (!text) return;
		const prev = tokens[tokens.length - 1];
		if (prev && prev.kind === kind) prev.text += text;
		else tokens.push({ kind, text });
	};

	while (i < line.length) {
		const ch = line[i]!;
		const next = line[i + 1];

		// Line comments
		if (slashComments && ch === "/" && next === "/") {
			push("comment", line.slice(i));
			break;
		}
		if (slashComments && ch === "/" && next === "*") {
			const end = line.indexOf("*/", i + 2);
			if (end >= 0) {
				push("comment", line.slice(i, end + 2));
				i = end + 2;
				continue;
			}
			push("comment", line.slice(i));
			break;
		}
		if (hashComments && ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
			push("comment", line.slice(i));
			break;
		}
		if (dashComments && ch === "-" && next === "-") {
			push("comment", line.slice(i));
			break;
		}

		// Strings
		if (ch === '"' || ch === "'" || (ch === "`" && (lang === "js" || lang === "sh" || lang === "rustgo"))) {
			let j = i + 1;
			while (j < line.length) {
				if (line[j] === "\\") { j += 2; continue; }
				if (line[j] === ch) { j += 1; break; }
				j += 1;
			}
			const raw = line.slice(i, j);
			if (lang === "json" && ch === '"' && /^\s*:/.test(line.slice(j))) {
				push("attr", raw);
			} else {
				push("string", raw);
			}
			i = j;
			continue;
		}

		// CSS properties / selectors / variables
		if (lang === "css" && ch === "-" && next === "-") {
			const m = /^--[A-Za-z0-9_-]+/.exec(line.slice(i));
			if (m) {
				push("attr", m[0]);
				i += m[0].length;
				continue;
			}
		}

		// Shell variables ($FOO / ${FOO})
		if (lang === "sh" && ch === "$") {
			const m = /^\$(?:\{[A-Za-z0-9_?@*#!-]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?@*#$-])/.exec(line.slice(i));
			if (m) {
				push("attr", m[0]);
				i += m[0].length;
				continue;
			}
		}

		// Decorators (@foo)
		if ((lang === "py" || lang === "js" || lang === "css") && ch === "@") {
			const m = /^@[A-Za-z_][A-Za-z0-9_-]*/.exec(line.slice(i));
			if (m) {
				push("attr", m[0]);
				i += m[0].length;
				continue;
			}
		}

		// Numbers
		if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
			const m = /^(?:0x[0-9a-fA-F_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9]+)?(?:px|rem|em|vh|vw|ms|s|%)?)/.exec(line.slice(i));
			if (m) {
				push("number", m[0]);
				i += m[0].length;
				continue;
			}
		}

		// Identifiers / Keywords / Types / Functions
		if (/[A-Za-z_$]/.test(ch)) {
			const m = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(line.slice(i));
			if (m) {
				const word = m[0];
				const after = line.slice(i + word.length);
				if (lang === "json" && (word === "true" || word === "false" || word === "null")) {
					push("keyword", word);
				} else if (keywords && (keywords.has(word) || (lang === "sql" && keywords.has(word.toUpperCase())))) {
					push("keyword", word);
				} else if (lang === "css" && /^\s*:/.test(after)) {
					push("attr", word);
				} else if (/^\s*\(/.test(after)) {
					push("fn", word);
				} else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
					push("type", word);
				} else {
					push("plain", word);
				}
				i += word.length;
				continue;
			}
		}

		push("plain", ch);
		i += 1;
	}

	return tokens;
}
