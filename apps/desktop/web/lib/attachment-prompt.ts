import type { DocumentAttachment } from "./app-types";

function escapeAttachmentName(name: string): string {
  return name
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function messageWithDocuments(
  message: string,
  documents: DocumentAttachment[],
): string {
  if (documents.length === 0) return message;
  const prompt = message.trim() || "请分析已附加的文件。";
  const content = documents
    .map((document) => {
      const source = document.path
        ? ` path="${escapeAttachmentName(document.path)}"`
        : "";
      return `<file name="${escapeAttachmentName(document.name)}"${source}>\n${document.text}\n</file>`;
    })
    .join("\n\n");
  return `${prompt}\n\n<openpi-attachments>\n${content}\n</openpi-attachments>`;
}
