"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { Scanner } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Progress parts, shared by both builds. Determinate: a ruler (1px edge base,
 * 2px ink fill that settles on each update, 900ms), stage nodes at each boundary that fill and grow
 * once passed, ticks underneath (every fifth longer) that ink as they're passed, stage labels sized in
 * proportion with the scanner on the current one, and a rolling percentage. Indeterminate: a 2px
 * segment that stretches across, its trailing edge 140ms behind; a still 20% block without motion.
 */

const SETTLE = "cubic-bezier(.34,1.3,.5,1)";
export type ProgressStage = { label: string; at: number };

/** Which stage a value (0–100) is in; stages.length when complete. */
export const stageIndex = (value: number, stages: readonly ProgressStage[]) => {
  if (value >= 100) return stages.length;
  // Past the last boundary but short of 100: every supplied stage is done.
  const i = stages.findIndex((s) => value < s.at);
  return i < 0 ? stages.length : i;
};

export function ProgressFace({
  value,
  stages,
  ticks = 50,
  label,
  status,
  statusSignal,
  paused,
  labelId,
}: {
  value: number;
  stages?: readonly ProgressStage[];
  ticks?: number;
  label?: React.ReactNode;
  status?: React.ReactNode;
  statusSignal?: boolean;
  paused?: boolean;
  /** The label's id: the progressbar is named by it (aria-labelledby on the root). */
  labelId?: string;
}) {
  const p = Math.max(0, Math.min(100, value));
  const si = stages ? stageIndex(p, stages) : -1;
  // A whole number of ticks, 1–200: zero, fractions or Infinity can't break the ruler.
  const tickCount = Number.isFinite(ticks) ? Math.min(200, Math.max(1, Math.round(ticks))) : 50;
  return (
    <div className="flex flex-col gap-3">
      {(label || status) && (
        <div className="flex flex-wrap items-end justify-between gap-3 gap-y-1">
          <span className="flex min-w-0 flex-col gap-1.5">
            {label && (
              <span id={labelId} className="font-mono text-[11px] font-medium tracking-[0.1em] whitespace-nowrap">
                {label}
              </span>
            )}
            {status && (
              <span aria-live="polite" className={cn("font-mono text-[10px] tracking-[0.06em] whitespace-nowrap transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", statusSignal ? "text-[var(--notchset-signal-text,var(--destructive))]" : "text-muted-foreground")}>
                {status}
              </span>
            )}
          </span>
          <RollingLabel text={`${String(Math.round(p)).padStart(2, "0")}%`} height={30} className="text-[28px] font-light" />
        </div>
      )}
      <div aria-hidden className="relative h-[26px]">
        <span className="absolute inset-x-0 top-[8.5px] h-px bg-[var(--notchset-control-edge,var(--input))]" />
        <span className="absolute start-0 top-2 h-0.5 bg-foreground" style={{ width: `${p}%`, transition: `width 900ms ${SETTLE}` }} />
        {stages?.map((s) => {
          const passed = p >= s.at;
          return (
            <svg key={s.label} width="11" height="11" viewBox="0 0 11 11" className="absolute top-[3.5px] -ms-[5.5px] overflow-visible" style={{ insetInlineStart: `${s.at}%` }}>
              <circle
                cx="5.5"
                cy="5.5"
                strokeWidth="1"
                className={cn(passed ? "fill-foreground stroke-foreground" : "fill-background stroke-[var(--notchset-control-edge,var(--input))]", "[transition:fill_200ms_linear,stroke_200ms_linear,r_300ms_cubic-bezier(.34,1.9,.5,1)]")}
                style={{ r: passed ? 4 : 3.5 }}
              />
            </svg>
          );
        })}
        <svg width="100%" height="6" className="absolute start-0 top-[18px] overflow-visible">
          {Array.from({ length: tickCount + 1 }, (_, i) => {
            const x = `${(i / tickCount) * 100}%`;
            return (
              <line
                key={i}
                x1={x}
                x2={x}
                y1={i % 5 === 0 ? 0 : 3}
                y2="6"
                strokeWidth="1"
                className={cn("transition-[stroke] duration-(--notchset-fade) ease-(--notchset-ease-fade)", (i / tickCount) * 100 <= p ? "stroke-foreground" : "stroke-[var(--notchset-control-edge,var(--input))]")}
              />
            );
          })}
        </svg>
      </div>
      {stages && (
        <div aria-hidden className="grid" style={{ gridTemplateColumns: stages.map((s, i) => `${Math.round(s.at - (stages[i - 1]?.at ?? 0))}fr`).join(" ") }}>
          {stages.map((s, i) => (
            <span
              key={s.label}
              className={cn("flex items-center gap-1.5 font-mono text-[10px] tracking-[0.12em] whitespace-nowrap transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", i <= si ? "text-foreground" : "text-muted-foreground", i === si ? "font-medium" : "font-normal")}
            >
              {i === si && !paused && <Scanner height={10} />}
              {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** The indeterminate segment on its base. */
export function ProgressIndeterminateBar() {
  return (
    <div aria-hidden className="relative h-0.5 overflow-hidden">
      <span className="absolute inset-x-0 top-px h-px bg-[var(--notchset-control-edge,var(--input))]" />
      <span className="absolute top-0 left-0 right-full h-0.5 bg-foreground animate-[notchset-ind-r_1600ms_cubic-bezier(.65,0,.35,1)_infinite,notchset-ind-l_1600ms_cubic-bezier(.65,0,.35,1)_140ms_infinite] motion-reduce:!left-[40%] motion-reduce:!right-[40%] motion-reduce:!animate-none in-data-[motion=off]:!left-[40%] in-data-[motion=off]:!right-[40%] in-data-[motion=off]:!animate-none" />
    </div>
  );
}

export const valueText = (value: number | null, stages?: readonly ProgressStage[]) => {
  if (value == null) return "Waiting";
  const si = stages ? stageIndex(value, stages) : -1;
  return `${Math.round(value)}%${stages && si < stages.length ? `, stage ${stages[si]!.label}` : ""}`;
};
