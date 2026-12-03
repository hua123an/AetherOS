"use client";

/**
 * Expandable Card (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/expandable-card
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { FlipText, NOTCHSET_ROOT, OWN_SOUND, playCue } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Expandable Card. A card whose whole header opens it: a kicker, a title, a
 * progress track of nodes and a count that flips as steps complete, and a chevron key that sinks
 * onto its plate while open. The body unfolds into checkable steps that stagger in; checking one
 * blooms its node, extends the track and marks it JUST NOW.
 */

/** `id` keeps a step's checked state with it when steps are added, removed or reordered (else its position). */
export type ExpandableStep = { id?: string; label: React.ReactNode; meta?: React.ReactNode; done?: boolean };

export type ExpandableCardProps = Omit<React.ComponentProps<"div">, "title"> & {
  title: React.ReactNode;
  kicker?: React.ReactNode;
  steps: readonly ExpandableStep[];
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A step was checked or unchecked. With this set the steps are controlled: pass `steps` back with the new `done` (or don't, to refuse). */
  onStepChange?: (index: number, done: boolean) => void;
  labels?: Partial<{ progress: string; complete: string; justNow: string }>;
};

function ExpandableCard({ title, kicker, steps, open: openProp, defaultOpen = false, onOpenChange, onStepChange, labels: labelsProp, className, ...props }: ExpandableCardProps) {
  const L = { progress: "{done} OF {n} STEPS COMPLETE", complete: "ALL {n} STEPS COMPLETE", justNow: "JUST NOW", ...labelsProp };
  const id = React.useId();
  const [ownOpen, setOwnOpen] = React.useState(defaultOpen);
  const open = openProp ?? ownOpen;
  // Controlled (onStepChange given): the steps' own `done` is the truth, so a refused change shows as
  // refused. Uncontrolled: checks live here, keyed by each step's id (or position).
  const controlled = Boolean(onStepChange);
  const keyOf = (s: ExpandableStep, i: number) => s.id ?? String(i);
  const [own, setOwn] = React.useState<Record<string, boolean>>({});
  const done = steps.map((s, i) => (controlled ? Boolean(s.done) : (own[keyOf(s, i)] ?? Boolean(s.done))));
  const [fresh, setFresh] = React.useState<number | null>(null);
  const headRef = React.useRef<HTMLButtonElement>(null);
  const toggle = () => {
    playCue(headRef.current, "tick");
    setOwnOpen(!open);
    onOpenChange?.(!open);
  };
  const check = (i: number, el: HTMLElement) => {
    const next = !done[i];
    if (!controlled) setOwn((o) => ({ ...o, [keyOf(steps[i]!, i)]: next }));
    setFresh(next ? i : null);
    if (next) playCue(el, "done");
    onStepChange?.(i, next);
  };
  const n = steps.length;
  const count = done.filter(Boolean).length;
  const lastDone = done.lastIndexOf(true);
  const pitch = 12.4;
  const trackW = Math.max(10, (n - 1) * pitch + 8);

  return (
    <div
      {...NOTCHSET_ROOT}
      data-slot="expandable-card"
      data-state={open ? "open" : "closed"}
      className={cn("group/card w-full border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) hover:border-foreground data-[state=open]:border-foreground", className)}
      {...props}
    >
      <button
        {...OWN_SOUND}
        ref={headRef}
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        data-slot="expandable-card-trigger"
        onClick={toggle}
        className={cn(`notchset-focus`, "flex w-full cursor-pointer items-center gap-4 border-0 bg-transparent p-4 text-start text-foreground [--notchset-focus-inset:-1px]")}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          {kicker && <span className="font-mono text-[10px] tracking-[0.14em] text-muted-foreground uppercase">{kicker}</span>}
          <span id={`${id}-title`} className="font-sans text-base leading-tight font-medium">
            {title}
          </span>
          <span className="mt-1 flex items-center gap-3">
            <svg aria-hidden width={trackW} height="8" viewBox={`0 0 ${trackW} 8`} className="flex-none overflow-visible">
              <line x1="4" y1="4" x2={trackW - 4} y2="4" stroke="var(--notchset-rule, var(--border))" strokeWidth="1" />
              <line
                x1="4"
                y1="4"
                x2={trackW - 4}
                y2="4"
                stroke="var(--foreground)"
                strokeWidth="1"
                style={{ transformBox: "view-box", transformOrigin: "4px 4px", transform: `scaleX(${lastDone > 0 ? (lastDone * pitch) / (trackW - 8) : 0})`, transition: "transform 420ms var(--notchset-ease-unfold)" }}
              />
              {done.map((d, i) => (
                <circle key={i} cx={4 + i * pitch} cy="4" strokeWidth="1" stroke="var(--foreground)" fill={d ? "var(--foreground)" : "var(--background)"} style={{ r: d ? "2.6px" : "2.2px", transition: "r 360ms var(--notchset-ease-bloom), fill 120ms linear" }} />
              ))}
            </svg>
            <span aria-live="polite" className="font-mono text-[10px] tracking-[0.08em] whitespace-nowrap text-muted-foreground tabular-nums">
              <FlipText>{(count === n ? L.complete : L.progress).replace("{done}", String(count)).replace("{n}", String(n))}</FlipText>
            </span>
          </span>
        </span>
        <span aria-hidden className="relative flex size-10 flex-none [--notchset-plate-color:var(--notchset-control-edge,var(--input))] group-hover/card:[--notchset-plate-color:var(--foreground)]">
          <span className={`notchset-plate`} />
          <span className="relative flex size-10 items-center justify-center border border-solid border-foreground bg-background transition-transform duration-[var(--notchset-key-up)] ease-[var(--notchset-ease-key-up)] group-data-[state=open]/card:translate-x-[2px] group-data-[state=open]/card:translate-y-[2px]">
            <svg width="12" height="12" viewBox="0 0 12 12" className="transition-transform duration-[360ms] ease-[cubic-bezier(.34,1.5,.5,1)] group-data-[state=open]/card:rotate-180">
              <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
            </svg>
          </span>
        </span>
      </button>
      <div
        id={`${id}-body`}
        role="region"
        aria-labelledby={`${id}-title`}
        aria-hidden={!open}
        inert={!open}
        className="grid transition-[grid-template-rows] duration-[460ms] ease-[var(--notchset-ease-unfold)]"
        style={{ gridTemplateRows: open ? "1fr" : "0fr" }}
      >
        <div className="min-h-0 overflow-hidden">
          <ul className="m-0 list-none border-t border-solid border-[var(--notchset-rule,var(--border))] p-0 py-1">
            {steps.map((s, i) => (
              <li key={i}>
                <div
                  {...OWN_SOUND}
                  role="checkbox"
                  aria-checked={done[i]}
                  tabIndex={0}
                  onClick={(e) => check(i, e.currentTarget)}
                  onKeyDown={(e) => {
                    if (e.key === " " || e.key === "Enter") {
                      e.preventDefault();
                      check(i, e.currentTarget);
                    }
                  }}
                  className={cn(
                    `notchset-focus`,
                    "group/step flex h-[38px] cursor-pointer items-center gap-3 px-4 [--notchset-focus-inset:-2px] hover:bg-accent pointer-coarse:h-11",
                    open && "motion-safe:animate-[notchset-row-in_420ms_var(--notchset-ease-settle)_both]",
                  )}
                  style={{ animationDelay: `${i * 40}ms` }}
                >
                  <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className="flex-none overflow-visible">
                    <circle cx="5" cy="5" r="4" fill="none" stroke="currentColor" strokeWidth="1" />
                    <circle cx="5" cy="5" fill="currentColor" className={done[i] ? "[r:2.4px]" : "[r:0px] group-hover/step:[r:1.2px]"} style={{ transition: "r 360ms var(--notchset-ease-bloom)" }} />
                  </svg>
                  <span className={cn("min-w-0 flex-1 font-sans text-[13px] font-medium transition-colors duration-(--notchset-fade) ease-(--notchset-ease-fade)", done[i] ? "text-muted-foreground" : "text-foreground")}>{s.label}</span>
                  <span className="font-mono text-[10px] tracking-[0.06em] whitespace-nowrap text-muted-foreground uppercase">{fresh === i ? L.justNow : s.meta}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

export { ExpandableCard };
