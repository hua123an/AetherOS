import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ConversationMessage } from "../../../types";
import { PREDICTIONS_STORAGE_KEY, PredictionGate, predictionMessages, predictionRequests, predictionTurnKey } from "../../../lib/composer-predictions";
import "./composer-predictions.css";

export interface ComposerPredictionsProps {
	threadId?: string;
	/** Persisted conversation identity, not the selected/temporary UI instance ID. */
	sessionId?: string;
	messages: ConversationMessage[];
	provider?: string;
	modelId?: string;
	draft: string;
	blocked: boolean;
	onAccept(text: string): void;
	children: ReactNode;
}

export function ComposerPredictions({ threadId, sessionId, messages, provider, modelId, draft, blocked, onAccept, children }: ComposerPredictionsProps) {
	const [enabled, setEnabled] = useState(() => {
		try { return window.localStorage.getItem(PREDICTIONS_STORAGE_KEY) !== "off"; } catch { return true; }
	});
	const [result, setResult] = useState<{ key: string; text: string } | null>(null);
	const gate = useRef(new PredictionGate());
	const descriptionId = useId();
	const context = predictionMessages(messages);
	const last = messages[messages.length - 1];
	const eligible = Boolean(enabled && !blocked && draft.length === 0 && threadId && sessionId && provider && modelId &&
		last?.role === "assistant" && !last.errorMessage && context.at(-1)?.role === "assistant");
	const payload = JSON.stringify({ provider, modelId, messages: context });
	const key = predictionTurnKey(sessionId, messages);
	const latest = useRef({ key, eligible });
	latest.current = { key, eligible };

	useEffect(() => {
		const onStorage = (event: StorageEvent) => {
			if (event.key === PREDICTIONS_STORAGE_KEY) setEnabled(event.newValue !== "off");
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, []);

	useEffect(() => {
		setResult(null);
		if (draft.length > 0) gate.current.consume(key);
		if (!eligible) { gate.current.invalidate(); return; }
		const version = gate.current.begin(key);
		if (version === null) return;
		// Debounce finished-response snapshots; never delay typing or sending.
		const timer = setTimeout(() => {
			void predictionRequests.request(key, JSON.parse(payload)).then((text) => {
				if (text && gate.current.current(key, version) && latest.current.key === key && latest.current.eligible) {
					setResult({ key, text });
				}
			}).catch(() => { /* Optional prediction failures are silent. */ });
		}, 350);
		return () => { clearTimeout(timer); gate.current.invalidate(); };
	}, [key, payload, eligible, draft]);

	const suggestion = eligible && result?.key === key ? result.text : null;
	const dismiss = () => { gate.current.consume(key); setResult(null); };
	const accept = () => {
		if (!suggestion) return;
		dismiss();
		onAccept(suggestion); // This callback only fills the draft; never a send callback.
	};
	return <div className="composer-predictions" onInputCapture={dismiss} onKeyDownCapture={(event) => {
		if (!suggestion || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
			(event.target as HTMLElement).tagName !== "TEXTAREA") return;
		if (event.key === "Tab") { event.preventDefault(); event.stopPropagation(); accept(); }
		else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); }
	}}>
		<div className="composer-predictions-control">
			<button type="button" aria-pressed={enabled} onClick={() => {
				gate.current.invalidate(); setResult(null); setEnabled(!enabled);
				try { window.localStorage.setItem(PREDICTIONS_STORAGE_KEY, enabled ? "off" : "on"); } catch { /* usable without storage */ }
			}} title="仅使用当前对话，调用当前模型生成；不检索记忆或连接的应用。可随时关闭。">
				下一条预测：{enabled ? "开" : "关"}
			</button>
			{enabled && <span>仅当前对话 · 不会自动发送</span>}
		</div>
		{suggestion && <div className="composer-prediction" id={descriptionId} role="status" aria-live="polite">
			<p>{suggestion}</p>
			<div className="composer-prediction-actions">
				<button type="button" onClick={accept}>Tab 接受并编辑</button>
				<button type="button" onClick={dismiss}>忽略</button>
				<span>发送前请检查，也可直接输入自己的消息</span>
			</div>
		</div>}
		{children}
	</div>;
}
