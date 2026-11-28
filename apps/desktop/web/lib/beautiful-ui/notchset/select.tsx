"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/*
 * Notchset Select parts, shared by both builds. The 40px trigger (a node, the value
 * rolling up as it changes, a muted meta and a chevron that turns), the panel under an 8px leader,
 * 48px options with a ring in a 40px gutter, an edge rail through the rings that draws down as the
 * panel opens, and one dot that travels the rail to the picked option before the panel closes.
 */

export const selectTriggerClass = cn(
  "group/select flex h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background px-3 text-start text-foreground outline-none transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) pointer-coarse:h-11",
  "data-[popup-open]:border-foreground data-[state=open]:border-foreground data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40",
);

export function SelectChevron() {
  return (
    <svg
      aria-hidden
      width="9"
      height="9"
      viewBox="0 0 12 12"
      className="flex-none transition-transform duration-300 ease-[cubic-bezier(.34,1.5,.5,1)] group-data-[popup-open]/select:rotate-180 group-data-[state=open]/select:rotate-180"
    >
      <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
    </svg>
  );
}

export function SelectNode() {
  return (
    <svg aria-hidden width="9" height="9" viewBox="0 0 9 9" className="flex-none">
      <circle cx="4.5" cy="4.5" r="3.5" fill="currentColor" />
    </svg>
  );
}

/**
 * The value's 20px window: when `rollKey` (the selected value) changes, the old label rolls up and out
 * as the new one rolls in (380ms). The current label always renders from `children`, so a label that
 * changes for the same value (a locale switch) updates at once.
 */
export function SelectRoll({ rollKey, children }: { rollKey: string; children: React.ReactNode }) {
  const [shown, setShown] = React.useState<{ key: string; node: React.ReactNode; prev: React.ReactNode | null; n: number }>({ key: rollKey, node: children, prev: null, n: 0 });
  if (shown.key !== rollKey) setShown((s) => ({ key: rollKey, node: children, prev: s.node, n: s.n + 1 }));
  return (
    <span className="relative block h-5 min-w-0 flex-1 overflow-hidden">
      {shown.prev !== null && (
        <span key={`p${shown.n}`} aria-hidden className="absolute inset-0 flex items-center truncate font-sans text-[13.5px] font-medium motion-safe:animate-[notchset-roll-out_380ms_cubic-bezier(.34,1.3,.5,1)_both] motion-reduce:hidden">
          {shown.prev}
        </span>
      )}
      <span key={`c${shown.n}`} className={cn("absolute inset-0 flex items-center truncate font-sans text-[13.5px] font-medium", shown.n > 0 && "motion-safe:animate-[notchset-roll-in_380ms_cubic-bezier(.34,1.3,.5,1)_both]")}>
        {children}
      </span>
    </span>
  );
}

/** The panel: matches the trigger's width, unrolls (grid rows) under an 8px leader. */
export const selectContentClass = cn(
  "group/menu relative z-50 grid w-(--anchor-width) min-w-(--radix-select-trigger-width) grid-rows-[1fr] border border-solid border-foreground bg-background text-foreground outline-none",
  "transition-[grid-template-rows] duration-(--notchset-unfold) ease-(--notchset-ease-unfold) delay-(--notchset-unfold-delay)",
  "data-[starting-style]:grid-rows-[0fr] data-[ending-style]:grid-rows-[0fr] data-[ending-style]:delay-0 data-[ending-style]:duration-(--notchset-fold) data-[ending-style]:ease-(--notchset-ease-fold)",
  "motion-safe:data-[state=open]:animate-[notchset-unfold_var(--notchset-unfold)_var(--notchset-ease-unfold)_var(--notchset-unfold-delay)_both] motion-safe:data-[state=closed]:animate-[notchset-fold_var(--notchset-fold)_var(--notchset-ease-fold)_both]",
);

export function SelectLeader() {
  return <span aria-hidden className="pointer-events-none absolute start-4 -top-[9px] h-2 w-px origin-top bg-foreground motion-safe:animate-[notchset-leader-y_100ms_var(--notchset-ease-travel)_both]" />;
}

/** 48px rows: ring, name over meta, a tag at the end. Disabled rows are muted with a rule ring. */
export const selectItemClass = cn(
  "group/opt relative flex h-12 cursor-pointer items-center gap-2.5 ps-10 pe-3.5 outline-none select-none",
  "data-[disabled]:cursor-not-allowed motion-safe:animate-[notchset-fade-in_160ms_linear_both,notchset-lift-down_340ms_cubic-bezier(.34,1.5,.5,1)_both] [animation-delay:calc(140ms+var(--row,0)*35ms)]",
);

export function SelectItemFace({ children, meta, tag, signalTag }: { children: React.ReactNode; meta?: React.ReactNode; tag?: React.ReactNode; signalTag?: boolean }) {
  return (
    <>
      <svg aria-hidden width="14" height="14" viewBox="0 0 14 14" className="absolute start-3.5 top-[17px] overflow-visible" data-slot="select-ring">
        <circle
          cx="7"
          cy="7"
          r="5"
          strokeWidth="1"
          className="fill-background stroke-[var(--notchset-control-edge,var(--input))] transition-[stroke] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-data-[selected]/opt:stroke-foreground group-data-[state=checked]/opt:stroke-foreground group-data-[disabled]/opt:stroke-[var(--notchset-rule,var(--border))]"
        />
      </svg>
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className="truncate font-sans text-[13px] font-medium text-foreground group-data-[disabled]/opt:text-muted-foreground">{children}</span>
        {meta && <span className="truncate font-mono text-[10px] tracking-[0.04em] text-muted-foreground tabular-nums">{meta}</span>}
      </span>
      {tag && <span className={cn("flex-none font-mono text-[10px] font-medium tracking-[0.1em] whitespace-nowrap", signalTag ? "text-foreground" : "text-muted-foreground")}>{tag}</span>}
    </>
  );
}

/**
 * The rail through every ring and the dot on the selected one. It measures the list it sits in, so
 * it fits any number of options; the dot glides (380ms) when the selection changes.
 */
export function SelectRail({ selectedAttr }: { selectedAttr: "data-selected" | 'data-state="checked"' }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  const [m, setM] = React.useState<{ top: number; h: number; dot: number | null }>({ top: 0, h: 0, dot: null });
  React.useLayoutEffect(() => {
    const list = ref.current?.parentElement;
    if (!list) return;
    const measure = () => {
      const rows = [...list.querySelectorAll<HTMLElement>("[role=option]")];
      if (!rows.length) return;
      const first = rows[0]!;
      const lastRow = rows[rows.length - 1]!;
      const sel = list.querySelector<HTMLElement>(`[role=option][${selectedAttr}]`);
      setM({ top: first.offsetTop + 24, h: lastRow.offsetTop - first.offsetTop, dot: sel ? sel.offsetTop + 21 : null });
    };
    measure();
    const mo = new MutationObserver(measure);
    mo.observe(list, { subtree: true, attributes: true, childList: true, attributeFilter: ["data-selected", "data-state", "aria-selected"] });
    return () => mo.disconnect();
  }, [selectedAttr]);
  return (
    <>
      <span
        ref={ref}
        aria-hidden
        className="pointer-events-none absolute start-[20.5px] w-px origin-top bg-[var(--notchset-control-edge,var(--input))] motion-safe:animate-[notchset-leader-y_440ms_var(--notchset-ease-travel)_160ms_both]"
        style={{ top: m.top, height: m.h }}
      />
      {m.dot !== null && (
        <span
          aria-hidden
          className="pointer-events-none absolute start-[18px] top-0 size-1.5 rounded-full bg-foreground transition-transform duration-[380ms] ease-[var(--notchset-ease-travel)] motion-safe:animate-[notchset-fade-in_160ms_linear_300ms_both]"
          style={{ transform: `translateY(${m.dot}px)` }}
        />
      )}
    </>
  );
}
