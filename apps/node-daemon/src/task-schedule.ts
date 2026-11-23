const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const WEEKDAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function fieldMatches(source: string, value: number, min: number, max: number, names: Record<string, number> = {}): boolean | undefined {
	if (source === "*" || source === "?") return true;
	const aliases = source.toLowerCase().replace(/[a-z]{3}/g, (token) => names[token] === undefined ? token : String(names[token]));
	for (const segment of aliases.split(",")) {
		const [rangePart, stepText] = segment.split("/");
		const step = stepText === undefined ? 1 : Number(stepText);
		if (!Number.isInteger(step) || step < 1) return undefined;
		let start: number; let end: number;
		if (rangePart === "*") { start = min; end = max; }
		else if (rangePart?.includes("-")) {
			const pair = rangePart.split("-").map(Number);
			if (pair.length !== 2 || pair.some((item) => !Number.isInteger(item))) return undefined;
			[start, end] = pair as [number, number];
		} else { start = Number(rangePart); end = start; if (stepText !== undefined) end = max; }
		if (start < min || end > max || start > end) return undefined;
		if (value >= start && value <= end && (value - start) % step === 0) return true;
	}
	return false;
}

/** Supports standard five-field UTC cron expressions used by task scheduling. */
export function nextCronRun(expression: string, from = new Date()): Date | undefined {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5 && fields.length !== 6) return undefined;
	const hasSeconds = fields.length === 6;
	const minute = (date: Date) => fieldMatches(fields[hasSeconds ? 1 : 0]!, date.getUTCMinutes(), 0, 59);
	const hour = (date: Date) => fieldMatches(fields[hasSeconds ? 2 : 1]!, date.getUTCHours(), 0, 23);
	const dom = (date: Date) => fieldMatches(fields[hasSeconds ? 3 : 2]!, date.getUTCDate(), 1, 31);
	const month = (date: Date) => fieldMatches(fields[hasSeconds ? 4 : 3]!, date.getUTCMonth() + 1, 1, 12, MONTHS);
	const dow = (date: Date) => {
		const value = date.getUTCDay();
		const field = fields[hasSeconds ? 5 : 4]!;
		return fieldMatches(field, value, 0, 7, WEEKDAYS) || (value === 0 && fieldMatches(field, 7, 0, 7, WEEKDAYS));
	};
	const second = (date: Date) => hasSeconds ? fieldMatches(fields[0]!, date.getUTCSeconds(), 0, 59) : true;
	const values = [minute(from), hour(from), dom(from), month(from), dow(from), second(from)];
	if (values.some((value) => value === undefined)) return undefined;
	const domIndex = hasSeconds ? 3 : 2; const dowIndex = hasSeconds ? 5 : 4;
	const domAny = fields[domIndex] === "*" || fields[domIndex] === "?"; const dowAny = fields[dowIndex] === "*" || fields[dowIndex] === "?";
	const start = new Date(from);
	if (hasSeconds) start.setUTCMilliseconds(0);
	else { start.setUTCSeconds(0, 0); start.setUTCMinutes(start.getUTCMinutes() + 1); }
	for (let i = 0; i < 527_040; i += 1) {
		const date = new Date(start.getTime() + i * (hasSeconds ? 60_000 : 60_000));
		const dateMatches = domAny && dowAny ? true : domAny ? Boolean(dow(date)) : dowAny ? Boolean(dom(date)) : Boolean(dom(date)) || Boolean(dow(date));
		if (minute(date) && hour(date) && month(date) && dateMatches) {
			if (!hasSeconds) return date;
			for (let s = 0; s < 60; s += 1) {
				const candidate = new Date(date);
				candidate.setUTCSeconds(s, 0);
				if (candidate > from && second(candidate)) return candidate;
			}
		}
	}
	return undefined;
}

export function nextTaskRun(schedule: unknown, from = new Date()): string | null {
	if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return null;
	const value = schedule as Record<string, unknown>;
	if (value.kind === "once" && typeof value.runAt === "string") {
		const date = new Date(value.runAt);
		return !Number.isNaN(date.getTime()) && date > from ? date.toISOString() : null;
	}
	if (value.kind === "cron" && typeof value.expression === "string") return nextCronRun(value.expression, from)?.toISOString() ?? null;
	return null;
}
