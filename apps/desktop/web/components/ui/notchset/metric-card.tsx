"use client";

/**
 * Metric Card (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/metric-card
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, GLIDE } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Metric Card (one file for both builds). A label, a rolling 46px value, a
 * square delta badge (ink up, signal-text down, its value rolling), a sub-line, and a 16-point
 * sparkline whose path and points glide to new data (560ms, 14ms a point), the last point hollow.
 */

function MetricSparkline({ series, className }: { series: readonly number[]; className?: string }) {
  const lo = Math.min(...series);
  const hi = Math.max(...series);
  const pts = series.map((v, i) => [4 + (i * 300) / Math.max(1, series.length - 1), 46 - ((v - lo) / Math.max(1e-9, hi - lo)) * 40] as const);
  return (
    <svg aria-hidden viewBox="0 0 308 52" width="150" height="26" className={cn("flex-none overflow-visible", className)}>
      <path fill="none" strokeWidth="1.6" className="stroke-[var(--notchset-control-edge,var(--input))]" style={{ d: `path("M ${pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(" L ")}")`, transition: `d 560ms ${GLIDE}` } as React.CSSProperties} />
      {pts.map(([x, y], i) => (
        <circle key={i} cx={x} strokeWidth="1.6" className={cn("stroke-foreground", i === pts.length - 1 ? "fill-background" : "fill-foreground")} style={{ cy: y, r: i === pts.length - 1 ? 3.2 : 1.8, transition: `cy 560ms ${GLIDE} ${i * 14}ms` }} />
      ))}
    </svg>
  );
}

function MetricCard({ label, value, delta, sub, series, format = (v: number) => Math.round(v).toLocaleString("en-US"), className }: { label: React.ReactNode; value: number; /** Percent change; negative is down. */ delta?: number; sub?: React.ReactNode; series?: readonly number[]; format?: (v: number) => string; className?: string }) {
  const up = (delta ?? 0) >= 0;
  return (
    <div {...NOTCHSET_ROOT} data-slot="metric-card" className={cn("border border-solid border-foreground bg-background text-foreground", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 pt-4">
        <span className="font-mono text-[10px] tracking-[0.12em] whitespace-nowrap text-muted-foreground">{label}</span>
        {delta != null && (
          <span
            className={cn("flex h-[22px] items-center gap-1.5 border border-solid px-2 font-mono text-[11px] font-medium transition-[color,border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", up ? "border-foreground text-foreground" : "border-[var(--notchset-signal-text,var(--destructive))] text-[var(--notchset-signal-text,var(--destructive))]")}
          >
            <span className="sr-only">{`${up ? "up" : "down"} ${Math.abs(delta).toFixed(1)}%`}</span>
            <svg aria-hidden width="8" height="8" viewBox="0 0 8 8" className="transition-transform duration-300" style={{ transform: up ? "none" : "scaleY(-1)" }}>
              <path d="M1.5 6.5 L6.5 1.5 M2.5 1.5 H6.5 V5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
            </svg>
            <span aria-hidden className="flex">
              <RollingLabel text={`${up ? "+" : "−"}${Math.abs(delta).toFixed(1)}%`} height={12} className="text-[11px]" />
            </span>
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-end justify-between gap-4 px-4 pt-5 pb-1.5">
        <div className="flex flex-col gap-2">
          <RollingLabel text={format(value)} height={52} className="text-[46px] font-light" />
          {sub && <span className="font-mono text-[10px] tracking-[0.08em] whitespace-nowrap text-muted-foreground">{sub}</span>}
        </div>
        {series && series.length > 1 && <MetricSparkline series={series} />}
      </div>
      <div className="h-3.5" />
    </div>
  );
}

export { MetricCard, MetricSparkline };
