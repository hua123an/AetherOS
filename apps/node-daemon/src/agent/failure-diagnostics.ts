export type PiFailureKind = "auth" | "context" | "protocol" | "network" | "budget" | "runtime" | "policy";

export function classifyPiFailure(error: unknown): PiFailureKind {
	const message = error instanceof Error ? error.message : String(error);
	if (/content.filter|guardrail.blocked/i.test(message)) return "policy";
	if (/401|403|unauthori[sz]ed|invalid.api.key|authentication/i.test(message)) return "auth";
	if (/context.{0,35}(limit|length|window|exceed)|maximum.context|too.many.tokens/i.test(message)) return "context";
	if (/budget|repeated the same tool call|capacity|concurrency limit/i.test(message)) return "budget";
	if (/429|502|503|504|rate.limit|ECONN|ENOTFOUND|fetch failed|socket hang|timed? ?out/i.test(message)) return "network";
	if (/protocol|unsupported|invalid.*(request|schema)|tool.*(schema|arguments)|400\b/i.test(message)) return "protocol";
	return "runtime";
}

/** Keep request bodies, headers and credential-bearing URLs out of daemon diagnostics. */
export function piFailureSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/https?:\/\/\S+/gi, "[url]")
		.replace(/\b(Bearer\s+)\S+/gi, "$1[redacted]")
		.replace(/((?:api[-_]?key|token|secret|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[redacted]")
		.replace(/\bsk-[\w-]+/g, "[redacted]")
		.split("\n")[0]!.slice(0, 700);
}
