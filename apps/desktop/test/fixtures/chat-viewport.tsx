// Dev-only real-component fixture. No daemon, user data, models or external requests.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ReferenceWorkspacePreview } from "../../web/components/surfaces/workspace/workspace-preview";
import { initTheme } from "../../web/lib/theme-manager";
import type { AgentInstance, ConversationSnapshot } from "../../web/types";
import "../../web/styles.css";

const params = new URLSearchParams(location.search);
if (params.has("parent")) {
  document.body.innerHTML = '<iframe title="聊天视口测试" id="viewport" style="border:0;width:800px;height:600px" src="' + location.pathname + '"></iframe>';
} else {
  const text = "长活动详情与项目上下文，不应挤占聊天可见区域。".repeat(40);
  const cards = Array.from({ length: 6 }, (_, i) => ({ id: `card-${i}`, title: `测试活动 ${i}`, summary: text, createdAt: new Date().toISOString(), status: "open" }));
  Object.assign(window, { aether: { onConversationEvent: () => () => {}, invoke: async (channel: string) => {
    if (channel === "list_action_cards") return { cards };
    if (channel === "list_personal_goals") return { goals: [{ id: "goal", title: "项目的真实目标", progress: 0.3 }] };
    if (channel === "get_safety_status") return null;
    return {};
  } } });
  initTheme();
  const instance: AgentInstance = { id: "viewport-session", status: "online", mode: "work", cwd: "/tmp/viewport-project", label: "长会话回归" };
  const messages = Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i + 1}：验证长会话仍可完整滚动，输入框保持可见。`, timestamp: Date.now() + i }));
  if (params.has("execution")) {
    messages.splice(0, messages.length);
    messages.push({ role: "user", content: "查看项目并总结", timestamp: Date.now() });
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "assistant", content: [
        { type: "thinking", thinking: "检查项目文件和执行结果。" },
        { type: "toolCall", id: `fixture-${i}`, name: "read", arguments: { path: `file-${i}.ts` } },
      ] as any, timestamp: Date.now() + i });
      messages.push({ role: "toolResult", toolCallId: `fixture-${i}`, toolName: "read", content: "文件内容", timestamp: Date.now() + i } as any);
    }
    messages.push({ role: "assistant", content: "项目检查完成，正文应该直接可见。", timestamp: Date.now() + 10 });
  }
  function Fixture() {
    const [session, setSession] = useState(instance.id);
    const [sidebar, setSidebar] = useState(false);
    const conversation: ConversationSnapshot = { instance: { ...instance, id: session }, state: { sessionId: session, thinkingLevel: "off", isStreaming: false, isCompacting: false, messageCount: messages.length, pendingMessageCount: 0 }, messages };
    const noop = () => {};
    return <ReferenceWorkspacePreview projectInstances={[instance]} chatInstances={[instance]} selectedInstanceId={session} conversation={conversation}
      conversationTitles={{ [instance.id]: "长会话回归" }} runningTools={[]} memoryEntries={[]} memoryCount={0} modelOptions={[]}
      loadingModels={false} configuring={false} sending={false} appMode="chat" slashCommands={[]} sidebarOpen={sidebar}
      onToggleSidebar={() => setSidebar(!sidebar)} onCollapseSidebar={() => setSidebar(false)} activeView="chat"
      onSelectConversation={setSession} onOpenProject={setSession} onNewProjectSession={noop} onNewConversation={() => setSession("new-test-session")}
      onOpenSettings={noop} onSend={async () => {}} onAbort={noop} onRemember={noop} onCreateTaskFromChat={noop}
      onModelChange={noop} onThinkingLevelChange={noop} onAppModeChange={noop}
      onNavigate={(view) => { document.body.dataset.lastNavigation = view; }} />;
  }
  createRoot(document.getElementById("root")!).render(<Fixture />);
}
