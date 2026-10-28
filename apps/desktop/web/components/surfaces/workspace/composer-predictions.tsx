import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ConversationMessage } from "../../../types";
import { PredictionGate, predictionMessages, predictionRequests, predictionTurnKey } from "../../../lib/composer-predictions";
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

/** Built-in inline prediction: a quiet ghost line rendered at the textarea's
 * caret origin. No toggle, no card, no buttons — Tab accepts, Escape or
 * typing dismisses. The machinery below only decides WHETHER a suggestion
 * exists; the presentation is a single ghost element. */
export function ComposerPredictions({ threadId, sessionId, messages, provider, modelId, draft, blocked, onAccept, children }: ComposerPredictionsProps) {
	const [result, setResult] = useState<{ key: string; text: string } | null>(null);
	const gate = useRef(new PredictionGate());
	const context = predictionMessages(messages);
	const last = messages[messages.length - 1];
	const eligible = Boolean(!blocked && draft.length === 0 && threadId && sessionId && provider && modelId &&
		last?.role === "assistant" && !last.errorMessage && context.at(-1)?.role === "assistant");
	const payload = JSON.stringify({ provider, modelId, messages: context });
	const key = predictionTurnKey(sessionId, messages);
	const latest = useRef({ key, eligible });
	latest.current = { key, eligible };

	useEffect(() => {
		setResult(null);
		// Typing merely hides the ghost; it must NOT consume the turn (a typed-
		// then-cleared draft would otherwise silence predictions for the whole
		// reply). Only an explicit Escape or a Tab accept consumes.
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
	return <div className="composer-predictions" onInputCapture={() => setResult(null)} onKeyDownCapture={(event) => {
		if (!suggestion || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
			(event.target as HTMLElement).tagName !== "TEXTAREA") return;
		if (event.key === "Tab") { event.preventDefault(); event.stopPropagation(); accept(); }
		else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); }
	}}>
		{suggestion && <p className="composer-ghost" role="status">{suggestion}</p>}
		{children}
	</div>;
}
