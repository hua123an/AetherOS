import { memo, useState, type ReactNode } from "react";
import {
	Bot,
	BrainCircuit,
	Check,
	ChevronRight,
	CircleStop,
	Copy,
	FileText,
	Search,
	Terminal,
	Wrench,
} from "../../icons.tsx";
import {
	contentImages,
	contentText,
	formatTime,
	isRecord,
	messageBlockCounts,
	messageReasoning,
	toolCallIconName,
	toolCalls,
	toolCallSummary,
	type ToolCallBlock,
	visibleMessageText,
} from "../../../lib/helpers";
import { MarkdownText } from "../../../lib/markdown";
import type { ConversationMessage } from "../../../types";
import { MessageImages } from "./message-images";
import { MessageDocuments } from "./message-documents";

function BlockRenderer({
	content,
	hideAssistantTools,
}: {
	content: unknown;
	hideAssistantTools?: boolean;
}): React.ReactNode {
	if (!Array.isArray(content)) return null;
	const parts: React.ReactNode[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		const type = typeof block.type === "string" ? block.type : "";
		if (type === "text" || type === "output_text") {
			parts.push(
				<div className="message-text" key={parts.length}>
					<MarkdownText text={String((block as { text: string }).text)} />
				</div>,
			);
		} else if (type === "thinking") {
			parts.push(
				<div className="activity-inline activity-thinking" key={parts.length}>
					<BrainCircuit size={12} />
					<span>思考 · 持续了几秒</span>
				</div>,
			);
		} else if (type === "toolCall" || type === "tool_use") {
			if (hideAssistantTools) continue;
			const tc = block as unknown as ToolCallBlock;
			const iconName = toolCallIconName(tc);
			const summary = toolCallSummary(tc);
			const IconComp =
				iconName === "terminal"
					? Terminal
					: iconName === "search"
						? Search
						: iconName === "file"
							? FileText
							: iconName === "bot"
								? Bot
								: Wrench;
			parts.push(
				<div className={`activity-inline activity-${iconName}`} key={`${tc.id || "tc"}-${parts.length}`}>
					<IconComp size={12} />
					<span className="activity-summary">{summary}</span>
				</div>,
			);
		} else if (type === "image") {
			const img = block as { data: string; mimeType: string };
			parts.push(
				<MessageImages images={[{ type: "image", data: img.data, mimeType: img.mimeType }]} key={parts.length} />,
			);
		}
	}
	return <>{parts}</>;
}

export const MessageItem = memo(function MessageItem({
	message,
	hideAssistantTools = false,
	onRemember,
}: {
	message: ConversationMessage;
	/** When true, skip in-message tool chips (toolResult rows already cover them). */
	hideAssistantTools?: boolean;
	onRemember?(text: string): void;
}) {
	const rawText = contentText(message.content);
	const text = (message.role === "user" ? visibleMessageText(rawText) : rawText)
		.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
	const images = contentImages(message.content);
	const calls = hideAssistantTools ? [] : toolCalls(message);
	const blockCounts = message.role !== "user" ? messageBlockCounts(message.content) : undefined;
	// Live tool-call status arrives via tool_execution_* stream events.
	const liveTools = (message.toolCalls ?? []).filter((tc) => tc.status === "running");
	// Reasoning/thinking blocks extracted from content (collapsible display).
	const reasoning = messageReasoning(message);
	// toolResult must use the same avatar+stack grid as assistant messages,
	// otherwise summary rows are wider and misaligned with assistant text.
	if (message.role === "toolResult") {
		const isSubagent = calls.some((c) => c.name === "subagent" || c.name === "subagent_status" || c.name === "subagent_stop");
		return (
			<article className="message tool-result">
				<div className={`message-avatar tool-avatar ${isSubagent ? "bg-sky-500/10 text-sky-400 border border-sky-500/20" : ""}`}>
					{isSubagent ? <Bot size={14} className="text-sky-400" /> : <Wrench size={14} />}
				</div>
				<div className="message-stack">
					<div className="message-body">
						{calls.map((call, index) => {
							const detailText = call.detail || "";
							const foldedMatch = detailText.match(/(?:~([0-9]+)\s+tokens\s+saved|节省约\s*([0-9]+)\s*Tokens?)/i);
							const tokensSaved = foldedMatch ? (foldedMatch[1] || foldedMatch[2]) : null;
							const isAssertionBlocked = detailText.includes("[Assertion Gate]") || detailText.includes("[Jev SafetyGate");
							const isRollbackTriggered = detailText.includes("[Physical Rollback]");
							const isJevRedacted = detailText.includes("[REDACTED_") || detailText.includes("[Jev LeakHunter");
							const isJevLoopBreak = detailText.includes("[Jev LoopBreaker") || detailText.includes("死循环") || detailText.includes("熔断");
							const isJevPatched = detailText.includes("[Jev 优化]") || detailText.includes("Auto-patched");
							const isCallSubagent = call.name === "subagent";

							return (
								<details className={`tool-trace ${message.isError ? "error" : ""}`} key={`${call.name}-${index}`}>
									<summary>
										<span className="flex items-center gap-1.5 flex-wrap">
											{isCallSubagent ? <Bot size={14} className="text-sky-400" /> : <Wrench size={14} />}
											{call.name}
											{tokensSaved && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/20" title="Jev 智能脱水压缩，大幅节省上下文窗口">
													⚡ 省 {tokensSaved} Tokens
												</span>
											)}
											{isJevRedacted && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/20" title="Jev 凭证猎手已自动脱敏代码与凭证泄露">
													🔒 凭证脱敏
												</span>
											)}
											{isAssertionBlocked && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-rose-500/15 text-rose-400 border border-rose-500/20" title="Jev SafetyGate 已物理拦截高危破坏性操作">
													🛑 门禁拦截
												</span>
											)}
											{isJevPatched && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-blue-500/15 text-blue-400 border border-blue-500/20" title="Jev SafetyGate 自动补全安全参数以防挂起">
													💡 自动防挂起
												</span>
											)}
											{isJevLoopBreak && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-red-500/15 text-red-400 border border-red-500/20" title="Jev 循环熔断器已介入，打破死循环">
													🛑 死循环熔断
												</span>
											)}
											{isRollbackTriggered && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/20" title="连续错误熔断，工作区已自动物理回滚">
													⚓ 自动物理回滚
												</span>
											)}
											{isCallSubagent && (
												<span className="inline-flex items-center px-1.5 py-0.2 text-[10px] font-medium rounded-full bg-sky-500/15 text-sky-400 border border-sky-500/20">
													🤖 独立子任务
												</span>
											)}
										</span>
										<span className="tool-trace-status">
											{message.isError ? (
												<>
													<CircleStop size={13} className="trace-icon error" />
													失败
												</>
											) : (
												<>
													<Check size={13} className="trace-icon ok" />
													完成
												</>
											)}
											<ChevronRight size={14} />
										</span>
									</summary>
									{call.detail && <pre>{call.detail}</pre>}
									{images.length > 0 && <MessageImages images={images} />}
								</details>
							);
						})}
					</div>
				</div>
			</article>
		);
	}
	const isUser = message.role === "user";
	// Empty assistant shells after tools are shown as toolResult rows — skip,
	// but keep the message alive while a live tool call is streaming into it.
	if (
		!isUser &&
		!text &&
		images.length === 0 &&
		!message.errorMessage &&
		calls.length === 0 &&
		!reasoning &&
		liveTools.length === 0
	) {
		return null;
	}

	// Build a compact trace badge like "2个工具 · 1段思考"
	let traceBadge: string | undefined;
	if (!isUser && blockCounts) {
		const parts: string[] = [];
		if (blockCounts.tools > 0) parts.push(`${blockCounts.tools}个工具`);
		if (blockCounts.thinking > 0) parts.push(`${blockCounts.thinking}段思考`);
		if (parts.length > 0) traceBadge = parts.join(" · ");
	}

	const isImageOnly = isUser && !text && images.length > 0;

	return (
		<article className={`message ${isUser ? "user" : "assistant"} ${isImageOnly ? "image-only" : ""}`}>
			{!isUser && (
				<div className="message-avatar">
					<Bot size={14} />
				</div>
			)}
			<div className="message-stack">
				{!isUser && (
					<div className="message-meta">
						<strong>OpenPI</strong>
						{traceBadge && <span className="message-trace-badge">{traceBadge}</span>}
						{message.recalledMemories && message.recalledMemories.length > 0 && (
							<span
								className="message-memory-badge"
								title={`本轮命中 ${message.recalledMemories.length} 条记忆：\n${message.recalledMemories
									.map((m) => `• [${m.type}] ${m.key}: ${m.value}`)
									.join("\n")}`}
							>
								<BrainCircuit size={12} />
								命中 {message.recalledMemories.length} 条记忆
							</span>
						)}
						<span>{formatTime(message.timestamp)}</span>
						{text && <MessageCopyButton text={text} />}
						{text && onRemember && (
							<button
								type="button"
								className="icon-button quiet message-remember-button"
								title="存为长期记忆"
								aria-label="存为长期记忆"
								onClick={() => onRemember(text)}
							>
								<BrainCircuit size={13} />
							</button>
						)}
					</div>
				)}
				{isUser && (
					<div className="user-message-meta">
						<span>{formatTime(message.timestamp)}</span>
						{text && <MessageCopyButton text={text} />}
						{text && onRemember && (
							<button
								type="button"
								className="icon-button quiet message-remember-button"
								title="存为长期记忆"
								aria-label="存为长期记忆"
								onClick={() => onRemember(text)}
							>
								<BrainCircuit size={13} />
							</button>
						)}
					</div>
				)}
				<div className="message-body">
					{liveTools.length > 0 && (
						<div className="tool-live-list">
							{liveTools.map((tc, tcIndex) => {
								const isBash = tc.name === "bash" || tc.name === "terminal" || tc.name === "exec";
								const IconComp = isBash ? Terminal : tc.name === "read" || tc.name === "edit" || tc.name === "write" ? FileText : tc.name === "grep" || tc.name === "find" ? Search : Wrench;
								const cmd = (tc as any).arguments?.command || (tc as any).arguments?.cmd || (tc as any).args?.command || (tc as any).args?.cmd;
								return (
									<div className="tool-live" key={`${tc.id || "live"}-${tcIndex}`}>
										<div className="tool-live-header">
											<IconComp size={13} className="tool-live-icon" />
											<span className="tool-live-name">{tc.name}</span>
											{cmd && (
												<span className="tool-live-args font-mono text-xs text-muted-foreground truncate max-w-[280px]" title={String(cmd)}>
													{String(cmd)}
												</span>
											)}
											<span className="tool-live-status">运行中</span>
										</div>
										{tc.result && <pre className="tool-live-output">{tc.result.slice(-800)}</pre>}
									</div>
								);
							})}
						</div>
					)}
					{reasoning && (
						<details className="message-reasoning" open={!text || undefined}>
							<summary className="flex items-center gap-1.5 cursor-pointer select-none">
								<BrainCircuit size={13} className={!text ? "animate-pulse text-sky-400" : "text-muted-foreground"} />
								<span className={!text ? "text-sky-400 font-medium" : ""}>{!text ? "正在深度思考…" : "思考过程"}</span>
								{!text && (
									<span className="inline-flex items-center gap-1 text-[11px] text-sky-400 font-mono ml-auto">
										<span className="inline-block w-1.5 h-1.5 rounded-full bg-sky-400 animate-ping" />
										思考推理中
									</span>
								)}
							</summary>
							<pre className="whitespace-pre-wrap font-mono text-xs text-muted-foreground mt-2 max-h-96 overflow-y-auto bg-black/10 dark:bg-black/30 p-2.5 rounded-lg border border-border/40">
								{reasoning}
								{!text && <span className="inline-block w-1.5 h-3.5 bg-sky-400 ml-1 animate-pulse align-middle" />}
							</pre>
						</details>
					)}
					{images.length > 0 && <MessageImages images={images} />}
					{isUser && <MessageDocuments content={message.content} />}
					{text && <div className="message-text">{isUser ? text : <MarkdownText text={text} />}</div>}
					{message.errorMessage && <div className="message-error">{message.errorMessage}</div>}
					{calls.map((call, index) => (
						<details className={`tool-trace ${message.isError ? "error" : ""}`} key={`${call.name}-${index}`}>
							<summary>
								<span>
									<Wrench size={14} />
									{call.name}
								</span>
								<span className="tool-trace-status">
									{message.isError ? (
										<>
											<CircleStop size={13} className="trace-icon error" />
											失败
										</>
									) : (
										<>
											<Check size={13} className="trace-icon ok" />
											完成
										</>
									)}
									<ChevronRight size={14} />
								</span>
							</summary>
							{call.detail && <pre>{call.detail}</pre>}
						</details>
					))}
				</div>
			</div>
		</article>
	);
});

function MessageCopyButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	const handleCopy = () => {
		void navigator.clipboard.writeText(text).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};
	return (
		<button
			type="button"
			className={`message-meta-copy-btn ${copied ? "copied" : ""}`}
			title={copied ? "已复制" : "复制消息"}
			aria-label={copied ? "已复制" : "复制消息"}
			onClick={handleCopy}
		>
			{copied ? <Check size={11} /> : <Copy size={11} />}
			<span>{copied ? "已复制" : "复制"}</span>
		</button>
	);
}

