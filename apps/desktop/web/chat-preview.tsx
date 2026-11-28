/*
 * Dev-only chat harness: renders the real workspace/chat components with a fixed
 * conversation (thinking, tool calls, markdown) so message rendering can be
 * checked without a daemon. Not referenced by index.html.
 */

import "@fontsource-variable/archivo";
import "@fontsource-variable/martian-mono";
import "./styles/tailwind.css";
import "./styles.css";
import "./styles/notchset-bridge.css";
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ReferenceWorkspacePreview } from "./components/surfaces/workspace/workspace-preview";
import { initTheme } from "./lib/theme-manager";
import type { AgentInstance, ConversationSnapshot, ConversationMessage } from "./types";

const stored = (() => {
	try {
		return localStorage.getItem("aether-theme");
	} catch {
		return null;
	}
})();
const dark = stored === "dark";
document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
document.documentElement.classList.toggle("dark", dark);
document.documentElement.classList.toggle("light", !dark);

Object.assign(window, {
	aether: {
		invoke: async (channel: string) => {
			if (channel === "list_action_cards") return { cards: [] };
			if (channel === "list_personal_goals") return { goals: [{ id: "goal", title: "让 follow_up 真正排队", progress: 0.62 }] };
			if (channel === "get_safety_status") return null;
			return {};
		},
		// The app subscribes to these on mount; without them the surface throws
		// "onConversationEvent is not a function" and the page renders blank.
		onConversationEvent: () => () => undefined,
		onRefreshData: () => () => undefined,
		onSpeechEvent: () => () => undefined,
	},
});
initTheme();

const now = Date.now();
const messages: ConversationMessage[] = [
	{
		role: "user",
		content: "follow_up 之前是不是假成功？顺手把排队语义补真，别动 daemon 的其它路径。",
		timestamp: now - 96_000,
	} as ConversationMessage,
	{
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking:
					"先确认 follow_up 的调用链：Electron IPC → Node daemon → Pi session。检查排队状态如何进入 journal 并在当前轮结束后 drain。",
			},
			{
				type: "toolCall",
				id: "t1",
				name: "bash",
				arguments: { command: "rg -n \"follow_up\" apps/node-daemon/src" },
			},
			{
				type: "toolCall",
				id: "t2",
				name: "read_file",
				arguments: { path: "apps/node-daemon/src/index.ts" },
			},
			{
				type: "text",
				text: [
					"## 结论",
					"",
					"`follow_up` 之前确实只做了两件事：解析参数、回 `true`。队列从来没被写过，所以界面上的 `#N` 永远是 1。",
					"",
					"改动落在三处：",
					"",
					"1. `follow_up` 现在写入 `PendingTurn`，并返回真实序号；",
					"2. 满队列时返回结构化错误，而不是继续假成功；",
					"3. drain 在 turn 结束时按序取，重启后从磁盘恢复。",
					"",
					"现在由 Node daemon 返回明确的 started / queued 状态和排队位置；队列消费与 journal 更新走同一条 Pi 会话路径。",
					"",
					"> 验证：`yarn typecheck` 与桌面端测试通过。",
				].join("\n"),
			},
		],
		timestamp: now - 92_000,
	} as ConversationMessage,
	{
		role: "toolResult",
		toolName: "bash",
		toolCallId: "t1",
		content: "apps/node-daemon/src/index.ts: command.type === \"follow_up\"\napps/node-daemon/src/agent/pi.ts: Pi session queue handling",
		timestamp: now - 91_000,
	} as ConversationMessage,
	{
		role: "assistant",
		content: "队列已经落盘；重启后用 `smoke:followup` 验证了 `queued #2` 和 drain 都真的执行了。",
		timestamp: now - 40_000,
	} as ConversationMessage,
];

const instance: AgentInstance = {
	id: "preview-session",
	status: "online",
	mode: "work",
	cwd: "/Users/huaan/aether-next",
	label: "follow_up 排队语义",
};

function Fixture() {
	const [session, setSession] = useState(instance.id);
	const [sidebar, setSidebar] = useState(true);
	const conversation: ConversationSnapshot = {
		instance: { ...instance, id: session },
		state: {
			sessionId: session,
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			messageCount: messages.length,
			pendingMessageCount: 0,
		},
		messages,
	};
	const noop = () => {};
	return (
		<ReferenceWorkspacePreview
			projectInstances={[instance]}
			chatInstances={[instance]}
			selectedInstanceId={session}
			conversation={conversation}
			conversationTitles={{ [instance.id]: "follow_up 排队语义" }}
			runningTools={[]}
			memoryEntries={[]}
			memoryCount={0}
			modelOptions={[{ id: "deepseek-v4", label: "DeepSeek V4.1 Flash", provider: "deepseek" } as never]}
			loadingModels={false}
			configuring={false}
			sending={false}
			appMode="chat"
			slashCommands={[]}
			sidebarOpen={sidebar}
			onToggleSidebar={() => setSidebar(!sidebar)}
			onCollapseSidebar={() => setSidebar(false)}
			activeView="chat"
			onSelectConversation={setSession}
			onOpenProject={setSession}
			onNewProjectSession={noop}
			onNewConversation={() => setSession("new-test-session")}
			onOpenSettings={noop}
			onSend={async () => {}}
			onAbort={noop}
			onRemember={noop}
			onCreateTaskFromChat={noop}
			onModelChange={noop}
			onThinkingLevelChange={noop}
			onAppModeChange={noop}
			onNavigate={noop}
		/>
	);
}

createRoot(document.getElementById("root")!).render(<Fixture />);
