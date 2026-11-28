import { useCallback, useEffect, useRef, useState } from "react";
import { desktopApi, type RuntimeTriggerRule } from "../../../api";
import { latestWorkProgress, workIsActive, workProgress, workProgressLabel, type WorkProgress } from "./superagent-work";
import type { SwarmAdoption } from "../../../lib/swarm-types";

type Row = Awaited<ReturnType<typeof desktopApi.listSuperagentTickets>>["tickets"][number];
type Evaluation = Awaited<ReturnType<typeof desktopApi.listSuperagentEvaluations>>["evaluations"][number];
const labels: Record<string, string> = { open: "排队 / 执行中", running: "执行中", queued: "排队中", dispatching: "分配中", waiting_for_person: "需要你处理", in_review: "待审查", ended: "已结束", stopped: "已停止", pending: "待评估", inflight: "评估中", needs_clarification: "需要澄清", failed: "失败", policy_changed: "策略已变更", observed: "仅观察", ignored: "未受理", blocked: "阻塞", ready: "待审查", completed: "已完成", dropped: "已放下" };
export interface CurrentConversationWork {
    status: string;
    cwd?: string;
    error?: string;
    progress?: WorkProgress;
}

type TriggerDraft = { name: string; topic: string; matchJson: string; actionKind: "notify" | "superagent"; prompt: string; cwd: string; debounceMs: string; cooldownMs: string };
const emptyTriggerDraft = (cwd = ""): TriggerDraft => ({ name: "", topic: "world.observation.recorded", matchJson: "{}", actionKind: "notify", prompt: "", cwd, debounceMs: "1000", cooldownMs: "0" });

export function CurrentConversationWorkProgress({ currentWork, onStop }: {
    currentWork: CurrentConversationWork;
    onStop?: () => void;
}) {
    return <section className="superagent-current-work" aria-live="polite">
        <div className="superagent-result-heading">
            <strong>当前对话任务 · {labels[currentWork.status] ?? currentWork.status}</strong>
            {workIsActive(currentWork.status) && <button type="button" onClick={onStop}>停止任务</button>}
        </div>
        {currentWork.error && <p role="alert">{currentWork.error}</p>}
        {workIsActive(currentWork.status) && <p className="superagent-progress" role="status">
            {currentWork.progress
                ? <><strong>{currentWork.progress.phase}</strong> · {currentWork.progress.message}</>
                : workProgressLabel(undefined, currentWork.status, currentWork.status) ?? "正在获取任务进度…"}
        </p>}
        {currentWork.cwd && <code>{currentWork.cwd}</code>}
    </section>;
}
export function workNeedsAttention(row: Row): boolean { return row.ticket.state === "waiting_for_person" || row.ticket.state === "in_review" || !!row.error; }
export function orderWork(rows: Row[]): Row[] { return [...rows].sort((a,b) => Number(workNeedsAttention(b)) - Number(workNeedsAttention(a))); }

export function mergeInboxSnapshot<T extends { ticket: { id: string }; progress?: WorkProgress | null }>(current: T[], incoming: T[]): T[] {
    const previous = new Map(current.map(row => [row.ticket.id, row]));
    return incoming.map(row => {
        const old = previous.get(row.ticket.id);
        if (!old) return row;
        const progress = latestWorkProgress(row.progress ?? undefined, old.progress ?? undefined);
        return progress === row.progress ? row : { ...row, progress };
    });
}

export function applyCachedInboxProgress<T extends { ticket: { id: string }; progress?: WorkProgress | null }>(incoming: T[], cached: ReadonlyMap<string, WorkProgress>): T[] {
    return incoming.map(row => {
        const progress = cached.get(row.ticket.id);
        if (!progress) return row;
        const latest = latestWorkProgress(row.progress ?? undefined, progress);
        return latest === row.progress ? row : { ...row, progress: latest };
    });
}

export function applyInboxProgress<T extends { ticket: { id: string }; progress?: WorkProgress | null }>(rows: T[], ticketId: string, value: unknown): T[] {
    const incoming = workProgress(value);
    if (!incoming) return rows;
    return rows.map(row => {
        if (row.ticket.id !== ticketId) return row;
        const progress = latestWorkProgress(row.progress ?? undefined, incoming);
        return progress === row.progress ? row : { ...row, progress };
    });
}

export interface SuperagentInboxTicketRowProps {
    title: string;
    source: string;
    stateLabel: string;
    ticketState: string;
    assignmentState?: string;
    progress?: WorkProgress | null;
    selected: boolean;
    onSelect: () => void;
}

export function SuperagentInboxTicketRow({ title, source, stateLabel, ticketState, assignmentState, progress, selected, onSelect }: SuperagentInboxTicketRowProps) {
    const progressLabel = workProgressLabel(progress ?? undefined, ticketState, assignmentState);
    return <button type="button" aria-pressed={selected} onClick={onSelect} style={{display:"block",width:"100%",textAlign:"left",padding:8}}>
        {stateLabel} · {title} <small>({source})</small>
        {progressLabel && <span className="superagent-inbox-progress" role="status">{progressLabel}</span>}
    </button>;
}

export function SuperagentInbox({ onOpenChange, currentWork, onStopCurrent, onSummary, defaultOpen }: {
    onOpenChange?: (open: boolean) => void;
    currentWork?: CurrentConversationWork;
    onStopCurrent?: () => void;
    /** Lets the collapsed composer strip show "N 待处理 / M 工单" without opening the panel. */
    onSummary?: (summary: { total: number; attention: number }) => void;
    /** A full page listing the backlog wants the panel open without a click. */
    defaultOpen?: boolean;
}) {
    const [open, setOpen] = useState(defaultOpen === true);
    const [rows, setRows] = useState<Row[]>([]);
    const [evaluations, setEvaluations] = useState<Evaluation[]>([]);
    const [triggerRules, setTriggerRules] = useState<RuntimeTriggerRule[]>([]);
    const [triggerDraft, setTriggerDraft] = useState<TriggerDraft>(() => emptyTriggerDraft(currentWork?.cwd));
    // Receipts for lanes merged into a base checkout: durable, and not tied to one swarm.
    const [adoptions, setAdoptions] = useState<SwarmAdoption[]>([]);
    const [editingTriggerId, setEditingTriggerId] = useState<string>();
    const [selected, setSelected] = useState<string>();
    const [text, setText] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const retry = useRef<{ticket:string; text:string; id:string} | undefined>(undefined);
    const cursor = useRef(0);
    const alive = useRef(true);
    const loading = useRef(false);
    const dirty = useRef(false);
    // A worker may publish its initial progress before the inbox's first ticket
    // snapshot contains the newly-created ticket. Keep that event until the row
    // arrives instead of silently dropping it.
    const liveProgress = useRef(new Map<string, WorkProgress>());
    const refresh = useCallback(async () => {
        if (loading.current) { dirty.current=true; return; }
        loading.current=true;
        try {
            do {
                dirty.current=false;
                // Read the notification page first. The later domain snapshot
                // then includes every transition we are about to acknowledge.
                const {notifications}=await desktopApi.listSuperagentNotifications(cursor.current);
                const [snapshot, assessment, rules, receipts] = await Promise.all([desktopApi.listSuperagentTickets(), desktopApi.listSuperagentEvaluations(), desktopApi.listRuntimeTriggerRules(), desktopApi.listSwarmAdoptions().catch(() => null)]);
                if (!alive.current) return;
                // A progress event can arrive while this snapshot request is in
                // flight. Keep the newest event instead of replacing it with a
                // snapshot captured just before that event was persisted.
                const withLiveProgress = applyCachedInboxProgress(snapshot.tickets, liveProgress.current);
                setRows(current => orderWork(mergeInboxSnapshot(current, withLiveProgress)));
                setSelected(current => current && snapshot.tickets.some(item => item.ticket.id === current)
                    ? current
                    : snapshot.tickets.find(item => item.ticket.state === "running" || ["dispatching", "running"].includes(item.ticket.assignmentState ?? item.assignment?.state ?? ""))?.ticket.id
                        ?? snapshot.tickets.find(item => ["open", "pending", "queued"].includes(item.ticket.state))?.ticket.id);
                setEvaluations(assessment.evaluations);
                setTriggerRules(rules);
                if (receipts) setAdoptions(receipts.adoptions);
                await Promise.all(notifications.filter(n=>!n.acknowledged).map(n=>desktopApi.ackSuperagentNotification(n.sequence,n.threadId)));
                if (notifications.length) cursor.current=notifications.at(-1)!.sequence;
                if (notifications.length===100) dirty.current=true;
            } while (dirty.current && alive.current);
        } catch (e) { if (alive.current) setError(String(e)); }
        finally { loading.current=false; }
    }, []);
    useEffect(() => {
        alive.current=true; void refresh();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unlisten=desktopApi.onConversationEvent(({event})=>{
            if (!event || typeof event!=="object") return;
            const value = event as {type?: string; ticketId?: string; progress?: Row["progress"]};
            const kind=value.type;
            if (kind === "superagent_progress" && typeof value.ticketId === "string" && value.progress) {
                const progress = workProgress(value.progress);
                if (progress) {
                    liveProgress.current.set(value.ticketId, latestWorkProgress(liveProgress.current.get(value.ticketId), progress)!);
                    if (liveProgress.current.size > 64) {
                        const oldest = liveProgress.current.keys().next().value;
                        if (oldest) liveProgress.current.delete(oldest);
                    }
                }
                setRows(current => applyInboxProgress(current, value.ticketId as string, value.progress));
            }
            if (!kind?.startsWith("superagent_") && kind!=="rpc_ready" && kind!=="stream_resync_required") return;
            if (!timer) timer=setTimeout(()=>{timer=undefined;void refresh();},150);
        });
        return ()=>{alive.current=false;unlisten();if(timer)clearTimeout(timer);};
    },[refresh]);
    useEffect(()=>{if (!open) return;void refresh();const interval=setInterval(()=>void refresh(),5000);return ()=>clearInterval(interval);},[open,refresh]);
    const row=rows.find(r=>r.ticket.id===selected);
    const waiting=evaluations.filter(e=>["needs_clarification","failed","policy_changed"].includes(e.state));
    const attentionCount=rows.filter(workNeedsAttention).length+waiting.length;
    useEffect(()=>{ onSummary?.({ total: rows.length, attention: attentionCount }); },[onSummary, rows.length, attentionCount]);
    const action=async (fn:()=>Promise<unknown>)=>{setBusy(true);setError(undefined);try {await fn();await refresh();} catch(e){setError(String(e));} finally {setBusy(false);} };
    const editTrigger=(rule:RuntimeTriggerRule)=>{
        const config=rule.action??{};
        setEditingTriggerId(rule.id);
        setTriggerDraft({name:rule.name,topic:rule.topic,matchJson:JSON.stringify(rule.match??{},null,2),actionKind:config.kind==="superagent"?"superagent":"notify",prompt:typeof config.prompt==="string"?config.prompt:"",cwd:typeof config.cwd==="string"?config.cwd:(currentWork?.cwd??""),debounceMs:String(rule.debounceMs??1000),cooldownMs:String(rule.cooldownMs??0)});
    };
    const saveTrigger=()=>void action(async()=>{
        const parsed=JSON.parse(triggerDraft.matchJson) as unknown;
        if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("事件匹配条件必须是 JSON 对象");
        const rule:RuntimeTriggerRule={...(editingTriggerId?{id:editingTriggerId}:{}),name:triggerDraft.name,topic:triggerDraft.topic,match:parsed as Record<string,unknown>,debounceMs:Number(triggerDraft.debounceMs),cooldownMs:Number(triggerDraft.cooldownMs),enabled:true,action:triggerDraft.actionKind==="superagent"?{kind:"superagent",prompt:triggerDraft.prompt,cwd:triggerDraft.cwd}: {kind:"notify"}};
        await desktopApi.upsertRuntimeTriggerRule(rule);
        setEditingTriggerId(undefined);setTriggerDraft(emptyTriggerDraft(currentWork?.cwd));
    });
    return <section className="superagent-inbox">
        <button type="button" className="today-os-agent-action-pill" onClick={()=>setOpen(value=>{const next=!value;onOpenChange?.(next);return next;})} aria-expanded={open}>任务收件箱 · {attentionCount} 待处理 / {rows.length} 工单</button>
        {open && <div className="superagent-result-card" style={{maxHeight:440,overflow:"auto"}}>
            <div className="superagent-result-heading"><strong>全部 SuperAgent 任务</strong><button type="button" disabled={busy} onClick={()=>void refresh()}>刷新</button></div>
            {currentWork && <CurrentConversationWorkProgress currentWork={currentWork} onStop={onStopCurrent} />}
            {error && <p role="alert">{error}</p>}
            {!rows.length && !evaluations.length && <p>还没有任务。可使用「委派给 SuperAgent」开始。</p>}
            {rows.map(r=><SuperagentInboxTicketRow key={r.ticket.id} title={r.ticket.title} source={r.ticket.source}
                stateLabel={labels[["ended","stopped"].includes(r.ticket.state)?r.ticket.state:r.report?.status??r.ticket.state]??r.ticket.state}
                ticketState={r.ticket.state} assignmentState={r.ticket.assignmentState ?? r.assignment?.state} progress={r.progress} selected={selected===r.ticket.id}
                onSelect={()=>{setSelected(r.ticket.id);setText("");retry.current=undefined;}} />)}
            {row && <article>
                <h4>{row.ticket.title}</h4><code>{row.assignment?.cwd??row.ticket.cwd}</code>
                {workProgressLabel(row.progress ?? undefined, row.ticket.state, row.assignment?.state) && <p className="superagent-progress" aria-live="polite"><strong>{row.progress ? `最新进度：${row.progress.phase}` : "执行状态"}</strong> · {row.progress?.message ?? workProgressLabel(undefined, row.ticket.state, row.assignment?.state)}</p>}
                {row.error && <p role="alert">{row.error}</p>}
                {row.report?.question && <p><strong>需要你回答：</strong>{row.report.question}</p>}
                {(row.report?.summary??row.assignment?.report) && <pre style={{whiteSpace:"pre-wrap",maxHeight:200,overflow:"auto"}}>{row.report?.summary??row.assignment?.report}</pre>}
                <details><summary>追问与处理记录 ({row.inputs?.length??0})</summary>{row.inputs?.map(i=><div key={i.id}><strong>{labels[i.state]??i.state}</strong><p>{i.body}</p>{i.result&&<pre style={{whiteSpace:"pre-wrap"}}>{i.result}</pre>}</div>)}</details>
                {row.ticket.state!=="stopped" && <>
                    <textarea aria-label="回答问题或继续原任务" placeholder="回答问题或继续原任务；恢复时会先检查现有工作，仍受原授权范围约束。" value={text} onChange={e=>setText(e.target.value)} style={{width:"100%"}}/>
                    <button type="button" disabled={busy||!text.trim()} onClick={()=>void action(async()=>{
                        const body=text.trim();if(!retry.current||retry.current.ticket!==row.ticket.id||retry.current.text!==body)retry.current={ticket:row.ticket.id,text:body,id:crypto.randomUUID()};
                        const result=await desktopApi.manageSuperagentInput(row.ticket.id,body,retry.current.id);if(!result.accepted)throw new Error("追问未受理");retry.current=undefined;setText("");
                    })}>回答 / 继续</button>
                    <button type="button" disabled={busy} onClick={()=>void action(()=>desktopApi.stopSuperagentTicket(row.ticket.id))}>停止此任务</button>
                    {workNeedsAttention(row) && <button type="button" disabled={busy} onClick={()=>void action(async()=>{const result=await desktopApi.closeSuperagentTicket(row.ticket.id);if(!result.success)throw new Error("仍有执行中或排队的工作，请等待或停止后再处理");})}>审查通过 / 结束</button>}
                </>}
            </article>}
            <details open={waiting.length>0}><summary>来源评估记录 ({evaluations.length})</summary>{evaluations.map(e=><div key={e.id} style={{padding:8}}><strong>{labels[e.state]??e.state}</strong> · {e.source}<small> · 策略 {e.policyRevision}</small>{e.result&&<details><summary>判断依据</summary><pre style={{whiteSpace:"pre-wrap"}}>{e.result}</pre></details>}{["failed","needs_clarification","policy_changed","ignored","observed"].includes(e.state)&&<><button type="button" disabled={busy} onClick={()=>void action(()=>desktopApi.reviewSuperagentEvaluation(e.id))}>按当前策略重评</button><button type="button" disabled={busy} onClick={()=>void action(()=>desktopApi.reviewSuperagentEvaluation(e.id,true))}>放下</button></>}</div>)}</details>
            <details>
                <summary>自动触发规则 ({triggerRules.length})</summary>
                <p>规则在事件去抖和冷却后触发。SuperAgent 动作会在所选工作区创建隔离工单。</p>
                {triggerRules.map(rule=><div key={rule.id} style={{display:"flex",gap:8,alignItems:"center",padding:"6px 0",borderBottom:"1px solid var(--border-subtle)"}}>
                    <span style={{flex:1}}><strong>{rule.enabled?"启用":"暂停"} · {rule.name}</strong><br/><small>{rule.topic} · 去抖 {rule.debounceMs}ms · 冷却 {rule.cooldownMs}ms · {rule.action?.kind==="superagent"?"SuperAgent":"事件"}</small></span>
                    <button type="button" disabled={busy} onClick={()=>editTrigger(rule)}>编辑</button>
                    <button type="button" disabled={busy} onClick={()=>void action(()=>desktopApi.upsertRuntimeTriggerRule({...rule,enabled:!rule.enabled}))}>{rule.enabled?"暂停":"启用"}</button>
                    <button type="button" disabled={busy} onClick={()=>void action(async()=>{if(rule.id)await desktopApi.deleteRuntimeTriggerRule(rule.id);})}>删除</button>
                </div>)}
                <form onSubmit={event=>{event.preventDefault();saveTrigger();}} style={{display:"grid",gap:8,marginTop:12}}>
                    <strong>{editingTriggerId?"编辑触发规则":"新建触发规则"}</strong>
                    <label>名称<input required value={triggerDraft.name} onChange={e=>setTriggerDraft(d=>({...d,name:e.target.value}))}/></label>
                    <label>事件 Topic<input required value={triggerDraft.topic} onChange={e=>setTriggerDraft(d=>({...d,topic:e.target.value}))} placeholder="world.observation.recorded"/></label>
                    <label>Payload 匹配条件（JSON）<textarea value={triggerDraft.matchJson} onChange={e=>setTriggerDraft(d=>({...d,matchJson:e.target.value}))} rows={3}/></label>
                    <div style={{display:"flex",gap:12}}>
                        <label>去抖毫秒<input type="number" min="0" max="300000" value={triggerDraft.debounceMs} onChange={e=>setTriggerDraft(d=>({...d,debounceMs:e.target.value}))}/></label>
                        <label>冷却毫秒<input type="number" min="0" max="2592000000" value={triggerDraft.cooldownMs} onChange={e=>setTriggerDraft(d=>({...d,cooldownMs:e.target.value}))}/></label>
                    </div>
                    <label>动作<select value={triggerDraft.actionKind} onChange={e=>setTriggerDraft(d=>({...d,actionKind:e.target.value as TriggerDraft["actionKind"]}))}><option value="notify">发布触发事件</option><option value="superagent">委派给 SuperAgent</option></select></label>
                    {triggerDraft.actionKind==="superagent"&&<>
                        <label>执行工作区<input required value={triggerDraft.cwd} onChange={e=>setTriggerDraft(d=>({...d,cwd:e.target.value}))} placeholder="绝对路径，必须是 Git 工作区"/></label>
                        <label>自动化指令<textarea required maxLength={24000} value={triggerDraft.prompt} onChange={e=>setTriggerDraft(d=>({...d,prompt:e.target.value}))} rows={4}/></label>
                    </>}
                    <div><button type="submit" disabled={busy}>{editingTriggerId?"保存规则":"创建规则"}</button>{editingTriggerId&&<button type="button" disabled={busy} onClick={()=>{setEditingTriggerId(undefined);setTriggerDraft(emptyTriggerDraft(currentWork?.cwd));}}>取消编辑</button>}</div>
                </form>
            </details>
            <details>
                <summary>泳道采纳记录 ({adoptions.length})</summary>
                <p>每条记录都是一次「采纳」：某条泳道的隔离 worktree 被合并进它的源工作区。worktree 删掉后，这里仍能查到改了什么、落在哪个 commit。</p>
                {!adoptions.length && <p>还没有采纳记录。泳道完成工作后，在泳道里点「采纳」即可。</p>}
                {adoptions.map((item) => <div key={`${item.commit}-${item.lane}-${item.at}`} style={{display:"grid",gap:2,padding:"6px 0",borderBottom:"1px solid var(--border-subtle)"}}>
                    <span style={{fontSize:12}}>
                        <strong>{item.lane}</strong>
                        <span style={{color:"var(--text-tertiary, #94a3b8)"}}> · {new Date(item.at).toLocaleString("zh-CN", { hour12: false })}</span>
                    </span>
                    <code style={{fontSize:11}}>{item.branch} → {item.baseCwd.split("/").filter(Boolean).at(-1)} @{item.commit.slice(0, 7)}</code>
                    <small style={{color:"var(--text-tertiary, #94a3b8)"}}>{item.files} 文件 +{item.insertions} −{item.deletions}{item.subject ? ` · ${item.subject}` : ""}</small>
                </div>)}
            </details>
        </div>}
    </section>;
}
