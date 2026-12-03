import { describe, expect, it } from "vitest";
import { messageWithDocuments, messageWithSessionRefs } from "./attachment-prompt";
import type { DocumentAttachment } from "./app-types";
import { visibleMessageText } from "./helpers";

const document: DocumentAttachment = {
  id: "doc-1",
  name: "notes & \"draft\".txt",
  path: `/tmp/<draft>.txt`,
  text: "Document contents",
};

describe("messageWithDocuments", () => {
  it("leaves messages without documents unchanged", () => {
    expect(messageWithDocuments("  hello  ", [])).toBe("  hello  ");
  });

  it("builds a prompt containing escaped document metadata and text", () => {
    expect(messageWithDocuments("Review this", [document])).toBe(
      "Review this\n\n<aether-attachments>\n<file name=\"notes &amp; &quot;draft&quot;.txt\" path=\"/tmp/&lt;draft&gt;.txt\">\nDocument contents\n</file>\n</aether-attachments>",
    );
  });

  it("provides a useful prompt when only documents are attached", () => {
    expect(messageWithDocuments("   ", [document])).toContain(
      "请分析已附加的文件。",
    );
  });
});

describe("messageWithSessionRefs", () => {
  it("leaves messages without session references unchanged", () => {
    expect(messageWithSessionRefs("hello", [])).toBe("hello");
  });

  it("wraps empty prompt with a clear read-history instruction and hides XML from visibleMessageText", () => {
    const out = messageWithSessionRefs("   ", [
      { id: "3247bcac-f1e5-42af-a7fe-aaa7d462bf84", title: '特斯拉 FSD "V15" <测试>' },
    ]);
    expect(out).toContain("请先读取我引用的历史会话内容");
    expect(out).toContain(
      '<session id="3247bcac-f1e5-42af-a7fe-aaa7d462bf84" title="特斯拉 FSD &quot;V15&quot; &lt;测试&gt;" />',
    );
    expect(visibleMessageText(out)).toBe(
      "请先读取我引用的历史会话内容，总结之前讨论的核心进展和结论，方便我们继续。",
    );
  });
});
