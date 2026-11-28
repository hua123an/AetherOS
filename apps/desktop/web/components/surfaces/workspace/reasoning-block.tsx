import { useMemo, useState } from "react";
import { ChevronDown } from "../../icons.tsx";

export function ReasoningBlock({
	reasoning,
	isWorking = false,
	defaultOpen = false,
}: {
	reasoning: string;
	isWorking?: boolean;
	defaultOpen?: boolean;
}) {
	const [isOpen, setIsOpen] = useState(defaultOpen);
	const charCount = reasoning.trim().length;

	const liveExcerpt = useMemo(() => {
		if (!isWorking || isOpen || !charCount) return "";
		const lines = reasoning
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		if (lines.length === 0) return "";
		return lines.slice(-2).join(" · ").slice(-180);
	}, [reasoning, isWorking, isOpen, charCount]);

	return (
		<div className={`chat-reasoning-wrap ${isWorking ? "is-working" : ""}`}>
			<details
				className={`chat-reasoning ${isWorking ? "is-working" : ""}`}
				open={isOpen}
				onToggle={(event) => setIsOpen(event.currentTarget.open)}
			>
				<summary>
					{isWorking && <span className="chat-reasoning-pulse" aria-hidden="true" />}
					<span>{isWorking ? "正在深度思考…" : "思考过程"}</span>
					{charCount > 0 && <span className="chat-reasoning-meta">{charCount} 字</span>}
					<ChevronDown size={13} style={{ transform: isOpen ? "rotate(180deg)" : undefined, transition: "transform 160ms ease" }} />
				</summary>
				<pre>{reasoning}</pre>
			</details>
			{liveExcerpt && (
				<button
					type="button"
					className="chat-reasoning-live-preview"
					aria-live="polite"
					title="点击展开完整思考过程"
					onClick={() => setIsOpen(true)}
				>
					{liveExcerpt}
				</button>
			)}
		</div>
	);
}
