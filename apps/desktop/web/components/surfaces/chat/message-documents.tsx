import { FileText, MessageSquare } from "../../icons.tsx";
import { contentDocuments, contentReferencedSessions } from "../../../lib/message-documents";
import "./message-documents.css";

export function MessageDocuments({ content, pending = false }: { content: unknown; pending?: boolean }) {
	const documents = contentDocuments(content);
	const sessions = contentReferencedSessions(content);
	if (documents.length === 0 && sessions.length === 0) return null;
	return (
		<>
			{sessions.length > 0 && (
				<ul className="message-documents" aria-label={`引用历史会话（${sessions.length}）`}>
					{sessions.map((session) => (
						<li className="message-document message-session-ref" key={`sess-${session.id}`}>
							<MessageSquare size={15} />
							<span className="message-document-name" title={session.title}>
								历史会话：{session.title}
							</span>
							<span className="message-document-status">{pending ? "读取历史中" : "已载入历史"}</span>
						</li>
					))}
				</ul>
			)}
			{documents.length > 0 && (
				<ul className="message-documents" aria-label={`文档附件（${documents.length}）`}>
					{documents.map((document, index) => (
						<li className="message-document" key={`${document.name}-${index}`}>
							<FileText size={16} />
							<span className="message-document-name" title={document.name}>{document.name || "未命名文件"}</span>
							<span className="message-document-status">{pending ? "发送中" : "随消息附加"}</span>
						</li>
					))}
				</ul>
			)}
		</>
	);
}
