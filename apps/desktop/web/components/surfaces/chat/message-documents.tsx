import { FileText } from "../../icons.tsx";
import { contentDocuments } from "../../../lib/message-documents";
import "./message-documents.css";

export function MessageDocuments({ content, pending = false }: { content: unknown; pending?: boolean }) {
	const documents = contentDocuments(content);
	if (documents.length === 0) return null;
	return (
		<ul className="message-documents" aria-label={`文档附件（${documents.length}）`}>
			{documents.map((document, index) => (
				<li className="message-document" key={`${document.name}-${index}`}>
					<FileText size={16} />
					<span className="message-document-name" title={document.name}>{document.name || "未命名文件"}</span>
					<span className="message-document-status">{pending ? "发送中" : "随消息附加"}</span>
				</li>
			))}
		</ul>
	);
}
