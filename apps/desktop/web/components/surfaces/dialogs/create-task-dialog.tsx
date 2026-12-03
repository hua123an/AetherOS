import { useEffect, useState } from "react";
import { X } from "../../icons.tsx";
import { desktopApi } from "../../../api";
import type { PersonalGoalRecord } from "../../../lib/app-types";
import type { CreateTaskInput, WorkspaceSummary } from "../../../types";
import { useDialogEscape } from "./use-dialog-escape";

export function buildGoalTaskSteps(phasePlan: string, taskPrompt: string, successCriteria: string[] = []) {
	const phases = phasePlan.split("\n").map((line) => line.trim()).filter(Boolean);
	if (phases.length === 0) return undefined;
	const objective = taskPrompt.trim() ? `任务总目标：\n${taskPrompt.trim()}\n\n` : "";
	return [
		...phases.map((phase, index) => ({
			id: `phase-${index + 1}`,
			title: phase,
			prompt: `${objective}完成阶段“${phase}”。遵循任务总目标，记录关键改动与可核验结果。`,
			...(index > 0 ? { dependsOn: [`phase-${index}`] } : {}),
		})),
		{
			id: "goal-review",
			title: "验收复核",
			prompt: `${objective}复核上述阶段是否完成，并对照目标成功标准逐项给出证据、未满足项和结论。${successCriteria.length ? `\n目标成功标准：\n${successCriteria.map((criterion) => `- ${criterion}`).join("\n")}` : "\n如目标尚未关联成功标准，请明确说明需要用户确认的验收条件。"}`,
			dependsOn: [`phase-${phases.length}`],
		},
	];
}

export function CreateTaskDialog({
	onClose,
	onCreate,
	busy,
	initialTitle = "",
	initialPrompt = "",
	initialCwd = "",
	initialGoalId = "",
}: {
	onClose(): void;
	onCreate(input: CreateTaskInput): Promise<void>;
	busy: boolean;
	initialTitle?: string;
	initialPrompt?: string;
	initialCwd?: string;
	initialGoalId?: string;
	workspaces?: WorkspaceSummary[];
}) {
	const [kind, setKind] = useState<"once" | "cron">("once");
	const [title, setTitle] = useState(initialTitle || "");
	const [prompt, setPrompt] = useState(initialPrompt || "");
	const [phasePlan, setPhasePlan] = useState("");
	const [cwd, setCwd] = useState(initialCwd || "");
	const [runAt, setRunAt] = useState("");
	const [cron, setCron] = useState("0 9 * * 5");
	const [reminder, setReminder] = useState(false);
	const [goals, setGoals] = useState<PersonalGoalRecord[]>([]);
	const [goalId, setGoalId] = useState("");
	useEffect(() => setGoalId(initialGoalId), [initialGoalId]);
	useEffect(() => {
		let current = true;
		void desktopApi.listPersonalGoals("active").then((result) => {
			if (current && Array.isArray(result?.goals)) setGoals(result.goals);
		}).catch(() => undefined);
		return () => { current = false; };
	}, []);
	useEffect(() => {
		setTitle(initialTitle || "");
		setPrompt(initialPrompt || "");
		setCwd(initialCwd || "");
	}, [initialTitle, initialPrompt, initialCwd]);
	useDialogEscape(true, onClose, busy);
	return (
		<div
			className="dialog-backdrop"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget && !busy) onClose();
			}}
		>
			<form
				className="dialog"
				role="dialog"
				aria-modal="true"
				aria-label="新建任务"
				onSubmit={(event) => {
					event.preventDefault();
					void onCreate({
						title,
						prompt,
						cwd: cwd || undefined,
						goalId: goalId || undefined,
						...(buildGoalTaskSteps(phasePlan, prompt, goals.find((goal) => goal.id === goalId)?.successCriteria) ? {
							steps: buildGoalTaskSteps(phasePlan, prompt, goals.find((goal) => goal.id === goalId)?.successCriteria),
						} : {}),
						schedule:
							kind === "once"
									? { kind, runAt: new Date(runAt).toISOString(), ...(reminder ? { action: "notify" as const } : {}) }
									: { kind, expression: cron, timezone: "UTC", ...(reminder ? { action: "notify" as const } : {}) },
					});
				}}
			>
				<div className="dialog-header">
					<div>
						<span className="eyebrow">自动化</span>
						<h2>新建任务</h2>
					</div>
					<button type="button" className="icon-button quiet" title="关闭" aria-label="关闭" onClick={onClose}>
						<X size={17} />
					</button>
				</div>
				<label>
					标题
					<input
						required
						value={title ?? ""}
						onChange={(event) => setTitle(event.target.value)}
						placeholder="例如：周五进展汇总"
					/>
				</label>
				<label>
					要做什么
					<textarea
						required
						value={prompt ?? ""}
						onChange={(event) => setPrompt(event.target.value)}
						placeholder="用自然语言描述助手每次该做什么"
						rows={5}
					/>
				</label>
				<label>
					执行阶段（可选，每行一个阶段）
					<textarea
						value={phasePlan}
						onChange={(event) => setPhasePlan(event.target.value)}
						placeholder="例如：检查现状\n实施改动\n运行验证"
						rows={3}
					/>
					<small>按顺序执行，并自动追加验收复核阶段；目标进度仍需按复核证据确认。</small>
				</label>
				<label><input type="checkbox" checked={reminder} onChange={(event) => setReminder(event.target.checked)} />到时直接提醒我</label>
				<label>
					工作目录（可选）
					<input value={cwd ?? ""} onChange={(event) => setCwd(event.target.value)} placeholder="/path/to/project" />
				</label>
				{goals.length > 0 && <label>
					关联目标（可选）
					<select value={goalId} onChange={(event) => setGoalId(event.target.value)}>
						<option value="">不关联目标</option>
						{goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
					</select>
				</label>}
				<div className="field-group">
					<span>计划类型</span>
					<div className="segmented">
						<button type="button" className={kind === "once" ? "active" : ""} onClick={() => setKind("once")}>
							单次
						</button>
						<button type="button" className={kind === "cron" ? "active" : ""} onClick={() => setKind("cron")}>
							周期
						</button>
					</div>
				</div>
				{kind === "once" ? (
					<label>
						运行时间
						<input
							type="datetime-local"
							required
							value={runAt ?? ""}
							onChange={(event) => setRunAt(event.target.value)}
						/>
					</label>
				) : (
					<label>
						Cron 表达式
						<input required value={cron ?? ""} onChange={(event) => setCron(event.target.value)} />
						<small>五段 cron，按时区 UTC 解释</small>
					</label>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						取消
					</button>
					<button className="button primary" disabled={busy}>
						{busy ? "创建中…" : "创建"}
					</button>
				</div>
			</form>
		</div>
	);
}
