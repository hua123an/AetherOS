import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageDocuments } from "../components/surfaces/chat/message-documents";
import { contentDocuments, contentReferencedSessions } from "./message-documents";
import { visibleMessageText } from "./helpers";

const payload = '请分析\n\n<aether-attachments>\n<file name="报告 &amp; &quot;预算&quot;.txt" path="/private/报告.txt">\nCONFIDENTIAL_DOCUMENT_BODY\n</file>\n\n<file name="notes.md">\nnotes\n</file>\n</aether-attachments>';

describe("persisted message documents", () => {
	it("extracts all document names and decodes escaped attributes", () => {
		expect(contentDocuments(payload)).toEqual([
			{ name: '报告 & "预算".txt', path: "/private/报告.txt" },
			{ name: "notes.md" },
		]);
		expect(visibleMessageText(payload)).toBe("请分析");
	});

	it("reads text blocks alongside images and survives transcript serialization", () => {
		const content = [{ type: "text", text: payload }, { type: "image", mimeType: "image/png", data: "AAAA" }];
		expect(contentDocuments(JSON.parse(JSON.stringify(content)))).toHaveLength(2);
	});

	it("supports legacy attachment separators without treating plain prose as an attachment", () => {
		expect(contentDocuments("<aether-attachments>\n--- old.md ---\nbody\n</aether-attachments>"))
			.toEqual([{ name: "old.md" }]);
		expect(contentDocuments('a <file name="not-an-attachment.txt">body</file>')).toEqual([]);
		expect(contentDocuments(undefined)).toEqual([]);
	});

	it("does not decode entities twice or expose raw HTML", () => {
		const content = '<aether-attachments><file name="&amp;lt;script&amp;gt;.txt">body</file></aether-attachments>';
		expect(contentDocuments(content)[0].name).toBe("&lt;script&gt;.txt");
		const html = renderToStaticMarkup(createElement(MessageDocuments, { content }));
		expect(html).not.toContain("<script>");
	});

	it("shows document chips, but never document bodies or local paths", () => {
		const html = renderToStaticMarkup(createElement(MessageDocuments, { content: payload }));
		expect(html).toContain("notes.md");
		expect(html).toContain("文档附件（2）");
		expect(html).toContain("随消息附加");
		expect(html).not.toContain("CONFIDENTIAL_DOCUMENT_BODY");
		expect(html).not.toContain("/private/");
	});

	it("distinguishes pending messages and does not create empty attachment lists", () => {
		expect(renderToStaticMarkup(createElement(MessageDocuments, { content: payload, pending: true }))).toContain("发送中");
		expect(renderToStaticMarkup(createElement(MessageDocuments, { content: "hello" }))).toBe("");
	});

	it("extracts and renders referenced historical session chips without leaking raw XML or IDs", () => {
		const sessionPayload = '继续聊上次的\n\n<aether-session-refs>\n<session id="3247bcac-f1e5-42af-a7fe-aaa7d462bf84" title="特斯拉 &amp; FSD V15" />\n</aether-session-refs>';
		expect(contentReferencedSessions(sessionPayload)).toEqual([
			{ id: "3247bcac-f1e5-42af-a7fe-aaa7d462bf84", title: "特斯拉 & FSD V15" },
		]);
		const html = renderToStaticMarkup(createElement(MessageDocuments, { content: sessionPayload }));
		expect(html).toContain("引用历史会话（1）");
		expect(html).toContain("历史会话：特斯拉 &amp; FSD V15");
		expect(html).toContain("已载入历史");
		expect(html).not.toContain("3247bcac-f1e5-42af-a7fe-aaa7d462bf84");
	});
});
