import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "vitest";
import { SuperagentWork } from "./superagent-work";

test("SuperAgent exposes coding and read-only review Worker Profiles", () => {
	const markup = renderToStaticMarkup(createElement(SuperagentWork, {
		sessionId: "thread-1", cwd: "/tmp/project", draft: "Review this project", isGitRepo: true, onSubmitted: () => {},
	}));
	assert.match(markup, /Worker Profile/);
	assert.match(markup, /value="coding"[^>]*>编码实施/);
	assert.match(markup, /value="review"[^>]*>只读审查/);
});
