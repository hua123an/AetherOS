// Development-only fixture. Synthetic records are explicitly labelled and never enter the app route.
import { createRoot } from "react-dom/client";
import { NowSurface } from "../now-surface";
import type {
	ActionCardRecord,
	PersonalGoalRecord,
} from "../../../../lib/app-types";
import type { AgentInstance, TaskRun } from "../../../../types";
import { setAgentOSRuntimeSnapshot } from "../../../../lib/agent-os";
import "../../../../styles.css";

const params = new URLSearchParams(location.search);
const width = Number(params.get("width")) || 960;
const height = Number(params.get("height")) || 800;
const long = params.has("long");
const empty = params.has("empty");
const text = long
	? "回归夹具长内容与无空格路径ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(15)
	: "确认当前变更范围，再决定是否执行下一步。";
const workspace = `/fixture/Today-项目${long ? "超长项目路径".repeat(12) : ""}`;
const createdAt = new Date().toISOString();
const instance: AgentInstance = {
	id: "fixture-session",
	sessionId: "fixture-session-id",
	cwd: workspace,
	status: "online",
	mode: "work",
	label: "测试会话",
};
let cards: ActionCardRecord[] = empty
	? []
	: Array.from({ length: 5 }, (_, i) => ({
			id: `fixture-card-${i}`,
			title: `测试建议 ${i + 1}${long ? text.slice(0, 120) : ""}`,
			summary: text,
			actionType: "fixture-only",
			payload: "{}",
			status: "open",
			createdAt,
		}));
const goals: PersonalGoalRecord[] = empty
	? []
	: [
			{
				id: "fixture-goal",
				title: `测试项目目标${long ? text.slice(0, 120) : "：完成今日页改造"}`,
				activeSessionId: "fixture-session-id",
				progress: 0.42,
				status: "active",
				priority: 1,
				source: "fixture",
				constraints: [],
				successCriteria: [],
				createdAt,
				updatedAt: createdAt,
			},
			{
				id: "personal-goal",
				title: "测试个人目标（未关联项目）",
				progress: 0.1,
				status: "active",
				priority: 2,
				source: "fixture",
				constraints: [],
				successCriteria: [],
				createdAt,
				updatedAt: createdAt,
			},
		];
const runs: TaskRun[] = empty
	? []
	: [
			{
				id: "queued",
				taskId: "测试排队任务",
				status: "queued",
				trigger: "manual",
				createdAt,
			},
			{
				id: "running",
				taskId: "测试后台任务",
				status: "running",
				trigger: "manual",
				createdAt,
				startedAt: createdAt,
			},
			{
				id: "done",
				taskId: "测试已完成任务",
				status: "succeeded",
				trigger: "manual",
				createdAt,
				finishedAt: createdAt,
				result: "测试回执：已完成，仅用于布局回归。",
			},
		];
setAgentOSRuntimeSnapshot({ daemonRunning: true, instances: empty ? [] : [instance], tasks: [], runs, health: {} });
Object.assign(window, {
	aether: {
		invoke: async (channel: string, args?: Record<string, unknown>) => {
			if (channel === "list_personal_goals") return { goals };
			if (channel === "list_personal_memories") return { memories: [] };
			if (channel === "list_action_cards") return { cards };
			if (channel === "execute_action_card") {
				document.body.dataset.executed = String(args?.id);
				cards = cards.map((card) =>
					card.id === args?.id
						? {
								...card,
								status: "acted",
								execution: {
									status: "succeeded",
									startedAt: createdAt,
									finishedAt: new Date().toISOString(),
									result: "夹具执行成功，未运行真实操作",
								},
							}
						: card,
				);
				return { success: true, message: "夹具执行成功，未运行真实操作" };
			}
			if (channel === "dismiss_action_card") {
				document.body.dataset.dismissed = String(args?.id);
				cards = cards.filter((card) => card.id !== args?.id);
				return { success: true };
			}
			return {};
		},
	},
});
const style = document.createElement("style");
style.textContent = `:root { --bg:#faf9f6; --bg-elevated:#ffffff; --bg-muted:#f0efeb; --text:#292825; --text-secondary:#74716a; --text-tertiary:#928e86; --border:#e7e4dd; --accent:#93654d; --accent-soft:#f6eee8; } html, body { margin:0; height:100%; background:#eae8e3; } #root { height:100%; } .fixture-banner { font:11px sans-serif; height:30px; padding:6px 12px; color:#5b554c; } .fixture-frame { width:min(${width}px,100%); height:${height}px; display:flex; margin:0 auto; border:1px solid #d8d5cd; }`;
document.head.append(style);
let attempts = 0;
function Fixture() {
	return (
		<>
			<div className="fixture-banner">
				Today 回归夹具 · 合成数据，非真实项目 · {width} × {height}
			</div>
			<div className="fixture-frame">
				<NowSurface
					workspace={empty ? undefined : workspace}
					userProfile={{ nickname: "测试用户" }}
					gitStatus={
						empty
							? undefined
							: {
									isRepo: true,
									branch: "test/today",
									files: [],
									ahead: 0,
									behind: 0,
								}
					}
					onNavigate={(view) => {
						document.body.dataset.navigation = view;
					}}
					onOpenSettings={() => {
						document.body.dataset.navigation = "settings";
					}}
					onSendPrompt={async (prompt) => {
						document.body.dataset.sent = prompt;
						attempts++;
						document.body.dataset.attempts = String(attempts);
						if (attempts === 1)
							throw new Error("夹具模拟失败，用于验证草稿重试");
					}}
				/>
			</div>
		</>
	);
}
createRoot(document.getElementById("root")!).render(<Fixture />);
