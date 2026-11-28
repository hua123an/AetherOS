import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FilePreviewContext } from "./file-links";
import { MessageInteractionContext } from "./message-interactions";
import { MarkdownText, renderInline } from "./markdown";

function renderInlineHtml(text: string): string {
	return renderToStaticMarkup(createElement("span", null, renderInline(text)));
}

describe("MarkdownText inline formatting", () => {
	it("renders inline code nested inside bold and italic without leaking raw backticks", () => {
		const html = renderInlineHtml("**`4800.0K` → `4.80M` ✅**");
		expect(html).toContain("<strong>");
		expect(html).toContain('<code class="md-inline-code">4800.0K</code>');
		expect(html).toContain('<code class="md-inline-code">4.80M</code>');
		expect(html).not.toContain("`");

		const italicCode = renderInlineHtml("*check `foo_bar` now*");
		expect(italicCode).toContain("<em>check <code class=\"md-inline-code\">foo_bar</code> now</em>");
	});

	it("does not turn snake_case identifiers into italics while still honoring standalone _italic_", () => {
		const snake = renderInlineHtml("Inspect my_var_name and aether_node_daemon_pid carefully.");
		expect(snake).not.toContain("<em>");
		expect(snake).toContain("my_var_name");
		expect(snake).toContain("aether_node_daemon_pid");

		const italic = renderInlineHtml("This is _emphasized text_ and __bold text__.");
		expect(italic).toContain("<em>emphasized text</em>");
		expect(italic).toContain("<strong>bold text</strong>");
	});

	it("renders nested links, strikethrough, and protects markdown syntax inside code spans", () => {
		const nested = renderInlineHtml("**[API Docs](https://example.com/docs)** and ~~old `v1`~~");
		expect(nested).toContain('<strong><a class="md-link" href="https://example.com/docs"');
		expect(nested).toContain('<del>old <code class="md-inline-code">v1</code></del>');

		const literal = renderInlineHtml("Run `echo **not_bold**` in shell");
		expect(literal).toContain('<code class="md-inline-code">echo **not_bold**</code>');
		expect(literal).not.toContain("<strong>");
		expect(literal).not.toContain("<em>");
	});

	it("renders bullet list items with bold inline code cleanly via MarkdownText", () => {
		const html = renderToStaticMarkup(
			createElement(MarkdownText, {
				text: "- **`4800.0K` → `4.80M`** ✅\n- 普通变量 `foo_bar` 和 plain_snake_case",
			}),
		);
		expect(html).toContain('<code class="md-inline-code">4800.0K</code>');
		expect(html).toContain('<code class="md-inline-code">4.80M</code>');
		expect(html).toContain("plain_snake_case");
		expect(html).not.toContain("<em>snake</em>");
		expect(html).not.toContain("`");
	});

	it("renders block and inline LaTeX formulas to native MathML while protecting currency strings", () => {
		const blockHtml = renderToStaticMarkup(
			createElement(MarkdownText, {
				text: "核心公式：\n\n$$\n\\sum_{i=1}^{n} \\frac{x_i}{n} = \\bar{x}\n$$\n\n以及行内 $E = mc^2$ 和 \\(\\alpha + \\beta\\)。",
			}),
		);
		expect(blockHtml).toContain("md-math-block");
		expect(blockHtml).toContain("<math ");
		expect(blockHtml).toContain("<mfrac>");
		expect(blockHtml).toContain("<munderover>");
		expect(blockHtml).toContain("md-math-inline");
		expect(blockHtml).toContain("<msup>");
		expect(blockHtml).toContain("α");

		// Currency strings from real pricing chats must NEVER be mangled as math
		const prices = renderInlineHtml(
			"输入/输出成本：$1.38/$3.00 线性涨到 $55.20/$120.00，Y轴：$0 / $250 / $500 / $750 / $1.00K，总价 $100 and $200",
		);
		expect(prices).not.toContain("<math");
		expect(prices).toContain("$1.38/$3.00");
		expect(prices).toContain("$55.20/$120.00");
		expect(prices).toContain("$0 / $250 / $500 / $750 / $1.00K");
	});

	it("syntax-highlights code blocks and renders line numbers for multi-line snippets", () => {
		const codeMd = [
			"```ts",
			"// compute sum",
			"export function add(a: number, b: number): number {",
			'  const label = "ok";',
			"  return a + b + 42;",
			"}",
			"```",
		].join("\n");
		const html = renderToStaticMarkup(createElement(MarkdownText, { text: codeMd }));
		expect(html).toContain("has-line-numbers");
		expect(html).toContain("md-code-ln");
		expect(html).toContain("hl-comment");
		expect(html).toContain("hl-keyword");
		expect(html).toContain("hl-string");
		expect(html).toContain("hl-number");
	});

	it("renders inline workspace file paths as clickable pills with live-preview button for HTML files", () => {
		const html = renderToStaticMarkup(
			createElement(
				FilePreviewContext.Provider,
				{ value: { openFilePreview: () => {} } },
				createElement(
					MessageInteractionContext.Provider,
					{ value: { onPreviewWorkspaceFile: () => {} } },
					createElement(MarkdownText, {
						text: "文件：`/Users/huaan/.aether/workspace/pelican-bike/index.html`，源码 `apps/desktop/web/App.tsx`，命令 `npm run dev`，价格 `$1.38/$3.00`",
					}),
				),
			),
		);
		expect(html).toContain("md-inline-file-pill");
		expect(html).toContain("/Users/huaan/.aether/workspace/pelican-bike/index.html");
		expect(html).toContain("md-inline-file-live-btn");
		expect(html).toContain("apps/desktop/web/App.tsx");
		expect(html).toContain('<code class="md-inline-code">npm run dev</code>');
		expect(html).toContain('<code class="md-inline-code">$1.38/$3.00</code>');
	});
});
