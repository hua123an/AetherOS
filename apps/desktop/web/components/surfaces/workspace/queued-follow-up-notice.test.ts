import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueuedFollowUpNotice } from "./queued-follow-up-notice";

function render(position?: number, durable?: boolean, uncertain?: boolean): string {
	return renderToStaticMarkup(createElement(QueuedFollowUpNotice, { position, durable, uncertain }));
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

	it("warns when the parked message exists only in memory", () => {
		const html = render(1, false);

		expect(html).toContain("队列持久化未确认，daemon 重启可能丢失");
	});

	it("shows an uncertain state while daemon reconnects", () => {
		const html = render(undefined, undefined, true);

		expect(html).toContain("排队状态待确认");
		expect(html).toContain("恢复连接后自动同步");
	});

	it("renders nothing for a nonsensical position", () => {
		expect(render(0)).toBe("");
		expect(render(-1)).toBe("");
		expect(render(Number.NaN)).toBe("");
	});
});
