export type SwarmRole = "lead" | "coder" | "tester" | "auditor" | "researcher" | "custom";

export type SwarmActivityKind = "wake" | "tool" | "text" | "error" | "done";

export interface SwarmActivityEntry {
	at: number;
	kind: SwarmActivityKind;
	label: string;
	detail?: string;
	durationMs?: number;
	isError?: boolean;
}

/** Live turn state of one member: what it is doing right now, not what it posted. */
export interface SwarmMemberActivity {
	phase: "running" | "idle";
	startedAt?: number;
	updatedAt: number;
	currentTool?: { name: string; detail: string; at: number };
	streamText?: string;
	events: SwarmActivityEntry[];
}

export interface SwarmMember {
	id: string;
	name: string;
	role: SwarmRole;
	avatar?: string;
	status: "idle" | "running" | "completed" | "error" | "waiting";
	/** raw daemon phase (working / waiting / stopped / killed) */
	phase?: string;
	currentTask?: string;
	model?: string;
	completedTasksCount: number;
	totalDurationMs?: number;
	live?: SwarmMemberActivity;
	/** the lane burned three turns on one post: it is parked on purpose, not idle */
	retryPaused?: boolean;
	failures?: number;
	lastError?: string;
}

export interface SwarmToolCall {
	name: string;
	args?: string;
	resultSummary?: string;
	durationMs?: number;
}

export interface SwarmTaskStep {
	id: string;
	memberId: string;
	role: SwarmRole;
	title: string;
	description?: string;
	/** durable board post kind so briefs ("派单") and worker reports ("回报") render accurately */
	postKind?: "brief" | "post" | "done" | "stall";
	seq?: number;
	rawText?: string;
	status: "pending" | "running" | "completed" | "failed";
	startedAt?: number;
	finishedAt?: number;
	toolCalls?: SwarmToolCall[];
	outputSummary?: string;
}

export interface SwarmWorkflow {
	id: string;
	title: string;
	members: SwarmMember[];
	steps: SwarmTaskStep[];
	activeMemberId?: string;
}

export const SWARM_ROLE_META: Record<
	SwarmRole,
	{ label: string; icon: string; color: string; bg: string; borderColor: string; description: string }
> = {
	lead: {
		label: "协调者",
		icon: "lead",
		color: "#7c3aed",
		bg: "rgba(124, 58, 237, 0.10)",
		borderColor: "rgba(124, 58, 237, 0.24)",
		description: "任务分解、派单调度与最终汇总",
	},
	coder: {
		label: "执行节点",
		icon: "coder",
		color: "#2563eb",
		bg: "rgba(37, 99, 235, 0.10)",
		borderColor: "rgba(37, 99, 235, 0.24)",
		description: "独立执行子任务并回报证据",
	},
	tester: {
		label: "验证节点",
		icon: "tester",
		color: "#059669",
		bg: "rgba(5, 150, 105, 0.10)",
		borderColor: "rgba(5, 150, 105, 0.24)",
		description: "运行测试、回归校验与断言检查",
	},
	auditor: {
		label: "审查节点",
		icon: "auditor",
		color: "#d97706",
		bg: "rgba(217, 119, 6, 0.10)",
		borderColor: "rgba(217, 119, 6, 0.24)",
		description: "只读审计、风险排查与合规复核",
	},
	researcher: {
		label: "调研节点",
		icon: "researcher",
		color: "#0891b2",
		bg: "rgba(8, 145, 178, 0.10)",
		borderColor: "rgba(8, 145, 178, 0.24)",
		description: "代码勘察、上下文检索与事实收集",
	},
	custom: {
		label: "协同节点",
		icon: "custom",
		color: "#64748b",
		bg: "rgba(100, 116, 139, 0.10)",
		borderColor: "rgba(100, 116, 139, 0.24)",
		description: "专项协同子代理",
	},
};

/* ------------------------------------------------------------------ */
/* Live swarm: the daemon's native board, not a replay of chat text    */
/* ------------------------------------------------------------------ */

export type SwarmLiveMember = {
	name: string;
	conversationId: string;
	role: string;
	phase: string;
	wakeMode: string;
	model: string | null;
	channels: string[] | null;
	lastReadSeq: number;
	/** consecutive failed turns on the same post; three pause the automatic retry */
	failures?: number;
	lastError?: string | null;
};

export type SwarmLivePost = {
	seq: number;
	agent: string;
	text: string;
	at: string;
	kind: string;
	channel?: string;
};

/** Shape of the daemon's `swarm_activity` result. */
export type SwarmActivitySnapshot = {
	head: number;
	members: Record<
		string,
		{
			phase: string;
			unread: number;
			wakePending?: boolean;
			conversationId?: string;
			lastError?: string | null;
			failures?: number;
			activity?: SwarmMemberActivity | null;
		}
	>;
};

/** Shape of the daemon's `swarm_snapshot` result. */
export type SwarmSnapshot = {
	title: string;
	head: number;
	self?: string;
	posts: SwarmLivePost[];
	members: Record<string, SwarmLiveMember>;
};

const LIVE_ROLE: Record<string, SwarmRole> = {
	coordinator: "lead",
	worker: "coder",
	narrator: "researcher",
	monitor: "auditor",
};

const LIVE_STATUS: Record<string, SwarmMember["status"]> = {
	working: "running",
	waiting: "waiting",
	stopped: "idle",
	killed: "error",
};

const ROLE_AVATAR: Record<SwarmRole, string> = {
	lead: "🧠", coder: "💻", tester: "🧪", auditor: "🛡️", researcher: "🔍", custom: "🤖",
};

function firstLine(text: string): string {
	const raw = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0) ?? "";
	// Strip leading Markdown heading markers so `#2 # Title` never renders a stray `#`.
	const cleaned = raw.replace(/^#{1,6}\s+/, "").trim();
	return cleaned.length > 84 ? `${cleaned.slice(0, 81)}…` : cleaned;
}

function summarizeExcerpt(text: string): string | undefined {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^---+$/.test(line));
	if (lines.length <= 1) {
		const single = lines[0] ?? "";
		return single.length > 84 ? single : undefined;
	}
	// Skip the title line and surface a clean 2-line preview of the actual content.
	const body = lines
		.slice(1, 4)
		.map((line) => line.replace(/^#{1,6}\s+/, "").replace(/^>\s*/, ""))
		.join(" · ");
	return body.length > 180 ? `${body.slice(0, 177)}…` : body;
}

function normalizePostKind(kind: string): SwarmTaskStep["postKind"] {
	if (kind === "brief" || kind === "post" || kind === "done" || kind === "stall") return kind;
	return "post";
}

/**
 * Project the durable board onto the lane view.
 *
 * The board is the truth: each lane is a member, each step is one of its posts, and `phase`
 * plus failure/report state distinguishes active (`running`), cleanly torn-down (`completed`),
 * manually stopped (`idle`), and failed (`error`) workers.
 */
export function mapSwarmSnapshotToWorkflow(
	snapshot: SwarmSnapshot | null | undefined,
	activity?: SwarmActivitySnapshot | null,
): SwarmWorkflow {
	const empty: SwarmWorkflow = { id: "swarm-live", title: "多智能体协同泳道", members: [], steps: [] };
	if (!snapshot) return empty;

	const posts = (snapshot.posts ?? []).filter((post) => post.kind !== "control");
	const latestPostSeq = posts.reduce((max, post) => Math.max(max, post.seq), 0);
	const byAuthor = new Map<string, SwarmLivePost[]>();
	for (const post of posts) byAuthor.set(post.agent, [...(byAuthor.get(post.agent) ?? []), post]);

	const rawMembers = Object.values(snapshot.members ?? {});
	const workerMembers = rawMembers.filter((entry) => entry.role !== "coordinator");

	const members: SwarmMember[] = rawMembers.map((member) => {
		const role = LIVE_ROLE[member.role] ?? "custom";
		const mine = byAuthor.get(member.name) ?? [];
		const latest = mine[mine.length - 1];
		const live = activity?.members?.[member.name]?.activity ?? undefined;
		const failures = activity?.members?.[member.name]?.failures ?? member.failures ?? 0;
		const lastError = activity?.members?.[member.name]?.lastError ?? member.lastError ?? undefined;
		const retryPaused = failures >= 3 && member.role !== "coordinator";

		// Determine accurate semantic status:
		// Ephemeral workers are torn down (`phase: "killed"`) after coordinator consolidation —
		// that is a clean completion when they posted output without errors, never an "error".
		let status: SwarmMember["status"];
		if (live?.phase === "running" || member.phase === "working") {
			status = "running";
		} else if (retryPaused) {
			status = "error";
		} else if (member.phase === "killed") {
			if (failures >= 3 || Boolean(lastError)) status = "error";
			else if (mine.length > 0) status = "completed";
			else status = "idle";
		} else if (member.phase === "waiting") {
			status = "waiting";
		} else {
			status = LIVE_STATUS[member.phase] ?? "idle";
		}

		const doing = live?.currentTool
			? `${live.currentTool.name} · ${live.currentTool.detail}`.trim()
			: live?.streamText
				? live.streamText
				: status === "running" && latest
					? firstLine(latest.text)
					: undefined;

		return {
			id: member.name,
			name: member.name,
			role,
			avatar: ROLE_AVATAR[role],
			status,
			phase: member.phase,
			...(doing ? { currentTask: doing } : {}),
			...(member.model ? { model: member.model } : {}),
			completedTasksCount: mine.length,
			...(live ? { live } : {}),
			...(retryPaused ? { retryPaused: true } : {}),
			...(failures > 0 ? { failures } : {}),
			...(lastError ? { lastError } : {}),
		};
	});

	// If every worker has settled (torn down / completed / idle / error) and the coordinator has
	// already acknowledged the latest board report, show the coordinator as completed instead of waiting.
	const coordinatorEntry = members.find((entry) => entry.role === "lead");
	const rawCoordinator = rawMembers.find((entry) => entry.role === "coordinator");
	if (
		coordinatorEntry
		&& rawCoordinator
		&& coordinatorEntry.status === "waiting"
		&& workerMembers.length > 0
		&& latestPostSeq > 0
		&& rawCoordinator.lastReadSeq >= latestPostSeq
		&& members.filter((entry) => entry.role !== "lead").every((entry) => entry.status !== "running" && entry.status !== "waiting")
	) {
		coordinatorEntry.status = "completed";
	}

	const steps: SwarmTaskStep[] = posts.map((post) => {
		const role = LIVE_ROLE[rawMembers.find((member) => member.name === post.agent)?.role ?? "worker"] ?? "custom";
		const at = Date.parse(post.at);
		return {
			id: `post-${post.seq}`,
			memberId: post.agent,
			role,
			postKind: normalizePostKind(post.kind),
			seq: post.seq,
			title: `#${post.seq} ${firstLine(post.text)}`,
			description: summarizeExcerpt(post.text),
			rawText: post.text,
			status: "completed",
			...(Number.isFinite(at) ? { finishedAt: at } : {}),
		};
	});

	// A working member has an open turn: show it rather than letting the lane look idle.
	for (const member of members) {
		if (member.status !== "running") continue;
		steps.push({
			id: `open-${member.id}`,
			memberId: member.id,
			role: member.role,
			title: member.currentTask ? `正在处理：${member.currentTask}` : "正在处理",
			status: "running",
		});
	}

	return {
		id: "swarm-live",
		title: snapshot.title?.trim() || "多智能体协同泳道",
		members,
		steps,
		...(members.find((member) => member.status === "running") ? { activeMemberId: members.find((member) => member.status === "running")!.id } : {}),
	};
}

/**
 * One lane's isolated Git worktree. A lane that shares the coordinator's checkout has
 * `shared: true` and no branch — the pane then says so instead of pretending it is isolated.
 */
export type SwarmWorktreeInfo = {
	name: string;
	branch: string;
	path: string;
	baseCwd: string;
	startPoint: string;
	shared: boolean;
	dirty: number;
	insertions: number;
	deletions: number;
	ahead: number;
};

/** A lane whose work was merged into a base checkout: the receipt the inbox keeps. */
export type SwarmAdoption = {
	at: string;
	lane: string;
	coordinator: string;
	branch: string;
	baseCwd: string;
	commit: string;
	subject: string;
	files: number;
	insertions: number;
	deletions: number;
};
