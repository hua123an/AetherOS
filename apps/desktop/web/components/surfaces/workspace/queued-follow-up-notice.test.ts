import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueuedFollowUpNotice } from "./queued-follow-up-notice";

function render(position?: number): string {
	return renderToStaticMarkup(createElement(QueuedFollowUpNotice, { position }));
}

describe("QueuedFollowUpNotice", () => {
	it("shows which slot the parked follow-up got", () => {
		const html = render(2);

		expect(html).toContain("排队中 #2");
		expect(html).toContain("当前这一轮结束后自动发送");
		expect(html).toContain('class="reference-queued-follow-up"');
		expect(html).toContain('role="status"');
	});

	it("still says the message is parked when the daemon gave no position", () => {
		const html = render(undefined);

		expect(html).toContain("排队中");
		expect(html).not.toContain("排队中 #");
	});

	it("renders nothing for a nonsensical position", () => {
		expect(render(0)).toBe("");
		expect(render(-1)).toBe("");
		expect(render(Number.NaN)).toBe("");
	});
});
