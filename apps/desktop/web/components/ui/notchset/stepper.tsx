"use client";

/**
 * Stepper (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/stepper
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, motionOff } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Stepper (no primitive, one file for both builds). 24px nodes: upcoming is an
 * edge ring with its number, current an ink ring whose dot pops in, done an ink disc with a check that
 * draws. Finishing a step traces the connector to the next node (420ms) and only then lights it (ring
 * 380ms, dot 420ms in); going back undoes at once. The step's content slides out 14px against the
 * direction of travel (110ms) and settles in from the other side. Horizontal: content below a rule.
 * Vertical: it unrolls inline under the current step.
 */

const TRACE = "cubic-bezier(.7,0,.25,1)";
const POP = "cubic-bezier(.34,1.9,.5,1)";
const SETTLE = "cubic-bezier(.34,1.3,.5,1)";

export type StepperStep = { label: React.ReactNode; description?: React.ReactNode; content?: React.ReactNode };

function StepNode({ n, state, arrive }: { n: number; state: "upcoming" | "current" | "done"; arrive: boolean }) {
  const done = state === "done";
  const now = state === "current";
  return (
    <svg aria-hidden width="24" height="24" viewBox="0 0 24 24" className="flex-none overflow-visible">
      <circle
        cx="12"
        cy="12"
        r="11"
        strokeWidth="1"
        className={cn(done ? "fill-foreground" : "fill-background", done || now ? "stroke-foreground" : "stroke-[var(--notchset-control-edge,var(--input))]")}
        style={{ transition: `fill 200ms linear, stroke 200ms linear ${arrive ? 380 : 0}ms` }}
      />
      <circle cx="12" cy="12" className="fill-foreground" style={{ r: now ? 3.5 : 0, transition: now ? `r 320ms ${POP} ${arrive ? 420 : 0}ms` : `r 140ms ${TRACE}` }} />
      <text x="12" y="15" textAnchor="middle" className="fill-muted-foreground font-mono text-[10px] font-medium transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)" style={{ opacity: done || now ? 0 : 1 }}>
        {n}
      </text>
      <path
        d="M7.5 12.3 L10.6 15.2 L16.5 9.2"
        fill="none"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeDasharray="14"
        className="stroke-background"
        style={{ strokeDashoffset: done ? 0 : 14, transition: done ? `stroke-dashoffset 280ms ${TRACE} 80ms` : "stroke-dashoffset 120ms linear" }}
      />
    </svg>
  );
}

function Stepper({
  steps,
  value,
  complete = false,
  orientation = "horizontal",
  className,
  "aria-label": ariaLabel = "Progress",
}: {
  steps: readonly StepperStep[];
  /** The current step's index. */
  value: number;
  /** Every step done (after the last one). */
  complete?: boolean;
  orientation?: "horizontal" | "vertical";
  className?: string;
  "aria-label"?: string;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  // What's shown lags the value by the slide-out (120ms); fwd says whether we arrived moving forward.
  // A missing or out-of-range value (NaN, -1, past the end) settles on the nearest step.
  const target = complete ? steps.length : Number.isFinite(value) ? Math.max(0, Math.min(steps.length, Math.trunc(value))) : 0;
  const [v, setV] = React.useState({ shown: target, asked: target, ph: "idle" as "idle" | "out" | "pre", nd: 1, fwd: true });
  if (v.asked !== target) setV((s) => ({ ...s, asked: target, nd: target > s.shown ? 1 : -1, ph: "out" }));
  React.useEffect(() => {
    if (v.ph !== "out") return;
    const t = v.asked;
    const fwd = v.nd > 0;
    if (motionOff(root.current)) {
      const id = setTimeout(() => setV((s) => ({ ...s, shown: t, ph: "idle", fwd })), 0);
      return () => clearTimeout(id);
    }
    const a = setTimeout(() => setV((s) => ({ ...s, shown: t, ph: "pre", fwd })), 120);
    return () => clearTimeout(a);
  }, [v.ph, v.asked, v.nd]);
  // Its own step: "pre" (placed, no transition) becomes "idle" (slides in) a beat later. Cleanup of the
  // effect above can never cancel it, so new content always ends up visible.
  React.useEffect(() => {
    if (v.ph !== "pre") return;
    const b = setTimeout(() => setV((s) => (s.ph === "pre" ? { ...s, ph: "idle" } : s)), 30);
    return () => clearTimeout(b);
  }, [v.ph]);

  const cur = v.shown;
  const shipped = cur >= steps.length;
  const body: React.CSSProperties = {
    opacity: v.ph === "idle" ? 1 : 0,
    transform: `translateX(${v.ph === "out" ? -v.nd * 14 : v.ph === "pre" ? v.nd * 14 : 0}px)`,
    transition: v.ph === "pre" ? "none" : v.ph === "out" ? `opacity 110ms linear, transform 110ms ${TRACE}` : `opacity 220ms linear, transform 380ms ${SETTLE}`,
  };
  const content = steps[Math.min(cur, steps.length - 1)]?.content;
  const state = (k: number) => (k < cur ? "done" : k === cur ? "current" : "upcoming") as "done" | "current" | "upcoming";
  const label = (k: number, s: StepperStep, inline = false) => (
    <>
      {/* In a narrow row each label keeps to its own column (an ellipsis, never into the next step). */}
      <span className={cn("font-mono text-[11px] font-medium tracking-[0.1em] whitespace-nowrap transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", !inline && "truncate", k <= cur ? "text-foreground" : "text-muted-foreground")}>{s.label}</span>
      {s.description && <span className={cn("font-sans text-[12px] whitespace-nowrap text-muted-foreground", !inline && "truncate")}>{s.description}</span>}
    </>
  );
  const line = (k: number, vertical: boolean) => (
    <span aria-hidden className={cn("relative", vertical ? "my-1.5 min-h-3.5 w-0.5 flex-1" : "mx-2 h-0.5 flex-1")}>
      <span className={cn("absolute bg-[var(--notchset-control-edge,var(--input))]", vertical ? "inset-y-0 start-px w-px" : "inset-x-0 top-px h-px")} />
      <span
        className={cn("absolute inset-0 bg-foreground", vertical ? "origin-top" : "origin-left rtl:origin-right")}
        style={{ transform: vertical ? `scaleY(${k < cur ? 1 : 0})` : `scaleX(${k < cur ? 1 : 0})`, transition: `transform 420ms ${TRACE}` }}
      />
    </span>
  );

  return (
    <div {...NOTCHSET_ROOT} ref={root} data-slot="stepper" data-orientation={orientation} className={cn("text-foreground", className)}>
      {orientation === "horizontal" ? (
        <>
          <ol aria-label={ariaLabel} className="m-0 grid list-none p-0" style={{ gridTemplateColumns: steps.length > 1 ? `repeat(${steps.length - 1}, minmax(0, 1fr)) auto` : "auto" }}>
            {steps.map((s, k) => (
              <li key={k} aria-current={k === cur ? "step" : undefined} className="flex min-w-0 flex-col gap-2.5">
                <div className="flex h-6 items-center">
                  <StepNode n={k + 1} state={state(k)} arrive={k === cur && v.fwd} />
                  {k < steps.length - 1 && line(k, false)}
                </div>
                <div className="flex min-w-0 flex-col gap-[3px] pe-2">{label(k, s)}</div>
              </li>
            ))}
          </ol>
          {content != null && (
            <div className="mt-[22px] min-h-[140px] border-0 border-t border-solid border-[var(--notchset-rule,var(--border))] pt-4">
              <div style={body} inert={v.ph !== "idle"}>
                {content}
              </div>
            </div>
          )}
        </>
      ) : (
        <ol aria-label={ariaLabel} className="m-0 flex list-none flex-col p-0">
          {steps.map((s, k) => (
            <li key={k} aria-current={k === cur ? "step" : undefined} className="grid grid-cols-[24px_minmax(0,1fr)] gap-x-3.5">
              <div className="flex flex-col items-center">
                <StepNode n={k + 1} state={state(k)} arrive={k === cur && v.fwd} />
                {k < steps.length - 1 && line(k, true)}
              </div>
              <div className="min-w-0 pb-3.5">
                <div className="flex h-6 items-center gap-2.5">{label(k, s, true)}</div>
                <div className="grid transition-[grid-template-rows] duration-[380ms] ease-[cubic-bezier(.16,1,.3,1)]" style={{ gridTemplateRows: k === cur && !shipped ? "1fr" : "0fr" }}>
                  <div className="min-h-0 overflow-hidden">
                    {k === cur && !shipped && (
                      <div className="px-0.5 pt-3 pb-1">
                        <div style={body} inert={v.ph !== "idle"}>
                          {s.content}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export { Stepper, StepNode };
