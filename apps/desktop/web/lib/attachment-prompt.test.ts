import { describe, expect, it } from "vitest";
import { messageWithDocuments } from "./attachment-prompt";
import type { DocumentAttachment } from "./app-types";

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
      "Review this\n\n<openpi-attachments>\n<file name=\"notes &amp; &quot;draft&quot;.txt\" path=\"/tmp/&lt;draft&gt;.txt\">\nDocument contents\n</file>\n</openpi-attachments>",
    );
  });

  it("provides a useful prompt when only documents are attached", () => {
    expect(messageWithDocuments("   ", [document])).toContain(
      "请分析已附加的文件。",
    );
  });
});
