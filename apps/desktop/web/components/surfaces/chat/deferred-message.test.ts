import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { DeferredMessage } from "./deferred-message";

afterEach(() => vi.unstubAllGlobals());

it("defers old message renderers while showing recent and searchable messages", () => {
	vi.stubGlobal("IntersectionObserver", class {});
	const old = vi.fn(() => "old widget");
	const recent = vi.fn(() => "recent reply");
	const tree = renderToStaticMarkup(createElement("div", null,
		createElement(DeferredMessage, { eager: false, children: old }),
		createElement(DeferredMessage, { eager: true, children: recent }),
	));
	expect(old).not.toHaveBeenCalled();
	expect(recent).toHaveBeenCalledOnce();
	expect(tree).toContain("recent reply");
	expect(tree).not.toContain("old widget");
	const searched = renderToStaticMarkup(createElement(DeferredMessage, { eager: true, children: old }));
	expect(searched).toContain("old widget");
});
