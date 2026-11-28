"use client";

/**
 * Usage Meter (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/usage-meter
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, GLIDE } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Usage Meter (no primitive, one file for both builds). Usage against a limit
 * as a strip of dots, each worth limit / dots: a dot takes the tone of the segment whose running total
 * holds its midpoint; the rest are free rings. Changes ripple across (220ms, 9ms a dot). A projection
 * marker sits at projected / limit and turns signal past the limit. The total and the legend roll.
 */

export type UsageTone = "ink" | "muted" | "edge";
const FILL: Record<UsageTone | "free", string> = {
  ink: "fill-foreground stroke-foreground",
  muted: "fill-muted-foreground stroke-muted-foreground",
  edge: "fill-[var(--notchset-control-edge,var(--input))] stroke-[var(--notchset-control-edge,var(--input))]",
  free: "fill-background stroke-[var(--notchset-rule,var(--border))]",
};

function UsageMeter({
  label,
  segments,
  limit: limitProp,
  unit = "M",
  dots: dotsProp = 60,
  projection,
  digits: digitsProp = 1,
  freeLabel = "FREE",
  noun,
  note,
  noteSignal,
  className,
  "aria-label": ariaLabel = "Usage",
}: {
  /** The caption at the top left. */
  label?: React.ReactNode;
  segments: readonly { label: string; value: number; tone: UsageTone }[];
  limit: number;
  /** After every number (the limit's unit). */
  unit?: string;
  dots?: number;
  /** The projected total at the end of the cycle: draws the marker. */
  projection?: number;
  digits?: number;
  freeLabel?: string;
  /** What's counted, after the limit: 12.4 M OF 15 M TOKENS. */
  noun?: string;
  /** The line under the legend (announced); signal colour if noteSignal. */
  note?: React.ReactNode;
  noteSignal?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const used = segments.reduce((a, s) => a + s.value, 0);
  // Bad input reads as nothing rather than NaN: a limit below 0 or not finite is 0, the dot track has 2–120
  // dots, and numbers show 0–6 decimals.
  const limit = Number.isFinite(limitProp) && limitProp > 0 ? limitProp : 0;
  const dots = Number.isFinite(dotsProp) ? Math.min(120, Math.max(2, Math.trunc(dotsProp))) : 60;
  const digits = Number.isInteger(digitsProp) ? Math.min(6, Math.max(0, digitsProp)) : 1;
  const free = Math.max(0, limit - used);
  const per = limit / dots;
  const cum = segments.reduce<number[]>((a, s) => [...a, (a.at(-1) ?? 0) + s.value], []);
  const over = projection != null && projection > limit;
  const at = projection != null && limit > 0 ? Math.min(1, Math.max(0, projection / limit)) : 0;
  const n = (v: number) => v.toFixed(digits);
  return (
    <div
      {...NOTCHSET_ROOT}
      data-slot="usage-meter"
      className={cn("flex flex-col gap-4 text-foreground", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        {label && <span className="font-mono text-[11px] font-medium tracking-[0.1em] whitespace-nowrap">{label}</span>}
        <span className="ms-auto flex h-[22px] items-center gap-[5px] border border-solid border-[var(--notchset-rule,var(--border))] px-2 font-mono text-[11px] font-medium tracking-[0.06em] whitespace-nowrap">
          <RollingLabel text={`${n(free)}${unit}`} height={12} className="text-[11px]" />
          <span className="text-muted-foreground">{freeLabel}</span>
        </span>
      </div>
      <div className="flex items-baseline gap-2 whitespace-nowrap">
        <RollingLabel text={n(used)} height={46} className="text-[44px] font-light" />
        <span className="font-mono text-[11px] tracking-[0.06em] text-muted-foreground">{unit} OF</span>
        <RollingLabel text={String(limit)} height={14} className="text-[11px]" />
        <span className="font-mono text-[11px] tracking-[0.06em] text-muted-foreground">
          {unit}
          {noun ? ` ${noun}` : ""}
        </span>
      </div>
      <div className="relative pt-5">
        {projection != null && (
          <>
            <span
              aria-hidden
              className={cn("absolute top-0 font-mono text-[10px] font-medium tracking-[0.08em] whitespace-nowrap motion-reduce:!transition-none", over ? "text-[var(--notchset-signal-text,var(--destructive))]" : "text-foreground")}
              style={{ left: `${at * 100}%`, translate: at > 0.8 ? "-100%" : "-50%", transition: `left 620ms ${GLIDE}, color 200ms linear` }}
            >
              PROJ {n(projection)}
              {unit}
            </span>
            <span
              aria-hidden
              className={cn("absolute top-3 -bottom-1 w-px motion-reduce:!transition-none", over ? "bg-[var(--notchset-signal-text,var(--destructive))]" : "bg-foreground")}
              style={{ left: `${at * 100}%`, transition: `left 620ms ${GLIDE}, background-color 200ms linear` }}
            />
          </>
        )}
        {/* The meter is the strip itself; the legend and note beside it keep their own roles. */}
        <div
          role="meter"
          aria-label={ariaLabel}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(used, limit)}
          aria-valuetext={`${n(used)}${unit} of ${limit}${unit}${projection != null ? `, projected ${n(projection)}${unit}` : ""}`}
        >
        <svg aria-hidden width="100%" viewBox="0 0 420 8" className="block overflow-visible">
          {Array.from({ length: dots }, (_, k) => {
            const mid = (k + 0.5) * per;
            const i = cum.findIndex((c) => mid < c);
            return (
              <circle
                key={k}
                cx={(3.5 + k * (413 / (dots - 1))).toFixed(1)}
                cy="4"
                r="2.7"
                strokeWidth="1"
                className={FILL[i >= 0 ? segments[i]!.tone : "free"]}
                style={{ transition: `fill 220ms linear ${k * 9}ms, stroke 220ms linear ${k * 9}ms` }}
              />
            );
          })}
        </svg>
        </div>
      </div>
      {/* One row where there is room; on a phone the legend wraps instead of squeezing its labels. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(88px,1fr))] gap-2 pt-1">
        {[...segments, { label: freeLabel, value: free, tone: "free" as const }].map((s) => (
          <div key={s.label} className="flex flex-col gap-1.5">
            <span className="flex items-center gap-1.5 font-mono text-[10px] tracking-[0.1em] whitespace-nowrap text-muted-foreground">
              <svg aria-hidden width="7" height="7" viewBox="0 0 7 7" className="flex-none">
                <circle cx="3.5" cy="3.5" r="2.9" strokeWidth="1" className={FILL[s.tone]} />
              </svg>
              {s.label}
            </span>
            <span className="flex items-baseline gap-[3px]">
              <RollingLabel text={n(s.value)} height={16} className="text-[14px] font-normal" />
              <span className="font-mono text-[11px] text-muted-foreground">{unit}</span>
            </span>
          </div>
        ))}
      </div>
      {note != null && (
        <span aria-live="polite" className={cn("font-mono text-[11px] tracking-[0.04em] [text-wrap:pretty] transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", noteSignal ? "text-[var(--notchset-signal-text,var(--destructive))]" : "text-muted-foreground")}>
          {note}
        </span>
      )}
    </div>
  );
}

export { UsageMeter };
