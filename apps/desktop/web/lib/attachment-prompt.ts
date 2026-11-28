import type { DocumentAttachment, ReferencedSessionAttachment } from "./app-types";

function escapeAttachmentName(name: string): string {
  return name
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function messageWithSessionRefs(
  message: string,
  sessions: ReferencedSessionAttachment[],
): string {
  if (sessions.length === 0) return message;
  const prompt =
    message.trim() ||
    "请先读取我引用的历史会话内容，总结之前讨论的核心进展和结论，方便我们继续。";
  const refs = sessions
    .map(
      (session) =>
        `<session id="${escapeAttachmentName(session.id)}" title="${escapeAttachmentName(session.title)}" />`,
    )
    .join("\n");
  return `${prompt}\n\n<aether-session-refs>\n${refs}\n</aether-session-refs>`;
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
  return `${prompt}\n\n<aether-attachments>\n${content}\n</aether-attachments>`;
}
