import { type ReactNode, useState } from "react";
import { ChevronDown, X } from "../../icons";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import type { AgentPresenceStatus } from "./personal-agent-blocks";
import "../../../styles/chat-status-bar.css";

const STATUS_LABELS: Record<AgentPresenceStatus, string> = {
  idle: "待命",
  working: "执行中",
  confirm: "待你确认",
};

/** Chat owns only one status row; detailed state stays opt-in and out of layout. */
export function ChatStatusBar({ status, detail, notice, compact = false, rightSlot, children, onNavigate }: {
  status: AgentPresenceStatus;
  detail?: string;
  notice?: string;
  compact?: boolean;
  rightSlot?: ReactNode;
  children: ReactNode;
  onNavigate: (view: "activity" | "today") => void;
}) {
  const [open, setOpen] = useState(false);
  const label = STATUS_LABELS[status];
  const showDetail = Boolean(detail && (!compact || status !== "idle"));
  function navigate(view: "activity" | "today") {
    setOpen(false);
    onNavigate(view);
  }
  return (
    <div className={compact ? "pa-chat-overview is-compact" : "pa-chat-overview"}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="pa-chat-status-trigger" aria-label={`AetherOS ${label}，${notice ? "有待处理事项，" : ""}查看状态详情`}>
            <span className={`pa-chat-status-dot pa-chat-status-${status}`} aria-hidden="true" />
            <span className="pa-chat-status-label">AetherOS · {label}</span>
            {showDetail && <span className="pa-chat-status-detail" title={detail}>{detail}</span>}
            {notice && <span className="pa-chat-status-notice" title={notice}>待处理</span>}
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent className="pa-chat-status-popover" side="bottom" align="start" collisionPadding={12} aria-label="助手状态详情">
          <div className="pa-chat-status-actions">
            <button type="button" onClick={() => navigate("activity")}>查看活动</button>
            <button type="button" onClick={() => navigate("today")}>打开今日</button>
            <button type="button" className="pa-chat-status-close" aria-label="收起状态详情" onClick={() => setOpen(false)}><X size={14} /></button>
          </div>
          {children}
        </PopoverContent>
      </Popover>
      {rightSlot && <div className="pa-chat-overview-right">{rightSlot}</div>}
    </div>
  );
}
