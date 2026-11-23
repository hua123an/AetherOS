export type DecisionAction = "IGNORE" | "REMEMBER" | "SUGGEST" | "ASK" | "PREPARE" | "EXECUTE" | "RESUME" | "MONITOR";

export type DecisionInput = {
	importance: number;
	relevance: number;
	confidence: number;
	expected_value: number;
	risk: number;
	interruption_cost: number;
	action_cost: number;
	has_permission: boolean;
	resumable: boolean;
};

export type DecisionResult = { action: DecisionAction; metrics: DecisionInput };

const DECISION_SCORE_FIELDS = ["importance", "relevance", "confidence", "expected_value", "risk", "interruption_cost", "action_cost"] as const;
const SAFE_SCORE_DEFAULTS: Record<(typeof DECISION_SCORE_FIELDS)[number], number> = {
	importance: 1, relevance: 1, confidence: 2, expected_value: 1, risk: 0, interruption_cost: 1, action_cost: 1,
};

function parseScore(value: unknown, fallback: number): { value: number; valid: boolean; supplied: boolean } {
	if (value === undefined) return { value: fallback, valid: true, supplied: false };
	if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3) return { value, valid: true, supplied: true };
	return { value: fallback, valid: false, supplied: true };
}

/** Normalize untrusted IPC input and make one deterministic, auditable choice. */
export function evaluateDecision(input: Record<string, unknown> = {}): DecisionResult {
	const parsedScores = Object.fromEntries(DECISION_SCORE_FIELDS.map((field) => [field, parseScore(input[field], SAFE_SCORE_DEFAULTS[field])])) as Record<(typeof DECISION_SCORE_FIELDS)[number], ReturnType<typeof parseScore>>;
	const hasInvalidScore = DECISION_SCORE_FIELDS.some((field) => !parsedScores[field].valid);
	const hasCompleteScores = DECISION_SCORE_FIELDS.every((field) => parsedScores[field].supplied);
	const metrics: DecisionInput = {
		importance: parsedScores.importance.value,
		relevance: parsedScores.relevance.value,
		confidence: parsedScores.confidence.value,
		expected_value: parsedScores.expected_value.value,
		risk: parsedScores.risk.value,
		interruption_cost: parsedScores.interruption_cost.value,
		action_cost: parsedScores.action_cost.value,
		has_permission: input.has_permission === true,
		resumable: input.resumable === true,
	};
	const { importance, relevance, confidence, expected_value: value, risk, interruption_cost: interruption, action_cost: cost, has_permission: permitted, resumable } = metrics;

	let action: DecisionAction;
	if (resumable) {
		if (!permitted || risk >= 2) action = "ASK";
		else if (confidence < 2) action = "MONITOR";
		else action = "RESUME";
	} else if (risk >= 2) {
		action = importance >= 2 || value >= 2 ? "ASK" : importance >= 1 && relevance >= 2 ? "REMEMBER" : "IGNORE";
	} else if (confidence === 0) {
		action = importance >= 2 && relevance >= 2 ? "MONITOR" : "IGNORE";
	} else if (!permitted) {
		action = importance >= 2 && (relevance >= 2 || value >= 2) ? "ASK" : importance >= 1 ? "SUGGEST" : "IGNORE";
	} else if (importance === 0 && relevance === 0) {
		action = "IGNORE";
	} else if (value >= 2 && interruption >= 2) {
		action = confidence >= 2 ? "PREPARE" : "MONITOR";
	} else if (importance >= 2 && relevance >= 2 && confidence === 3 && value >= 2 && cost <= 1) {
		action = "EXECUTE";
	} else if (confidence === 1 && (importance >= 2 || relevance >= 2)) {
		action = "MONITOR";
	} else if (importance >= 2) {
		action = "SUGGEST";
	} else if (cost === 0 && (importance >= 1 || relevance >= 2)) {
		action = "REMEMBER";
	} else {
		action = "IGNORE";
	}

	// Invalid score values are rejected conservatively. Partial score vectors can
	// still inform low-impact actions, but never authorize execution or preparation.
	if (hasInvalidScore) action = "ASK";
	else if (!hasCompleteScores && (action === "EXECUTE" || action === "PREPARE" || action === "RESUME")) action = "ASK";
	return { action, metrics };
}
