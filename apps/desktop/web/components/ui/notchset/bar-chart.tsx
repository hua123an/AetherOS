"use client";

/**
 * Bar Chart (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/bar-chart
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { ChartTable } from "@/lib/beautiful-ui/notchset/chart-table";
import { NOTCHSET_ROOT, motionOff, GLIDE, frames, wait } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Bar Chart (hand-built SVG, one file for both builds). Square bars on a 440 × 180
 * plot with the y-axis on the right (gridlines, ticks, mono labels), an ink baseline with a tick under
 * each labelled bar, and two-row labels. Outlined bars (weekends) are drawn as a 1px ink stroke. A
 * dashed average line glides with its AVG box. Bars grow from the baseline on mount and whenever the
 * data changes (640ms, staggered). Hovering a column dims the rest and lifts its value above it.
 */

const ROLL = "cubic-bezier(.34,1.15,.5,1)";
const W = 440;
const H = 180;
const VW = 484;
const VH = 218;

export type BarDatum = { label?: string; sub?: string; value: number; outline?: boolean };
const short = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}K` : String(Math.round(n)));

function BarChart({
  data,
  yMax,
  yTicks = 4,
  unit,
  average = true,
  gap,
  stagger,
  format = short,
  active: activeProp,
  onActiveChange,
  className,
  "aria-label": ariaLabel = "Bar chart",
}: {
  data: readonly BarDatum[];
  yMax: number;
  /** Gridlines above zero. */
  yTicks?: number;
  /** The caption over the axis. */
  unit?: string;
  average?: boolean;
  /** Gap between bars (default 22px up to 10 bars, else 4px). */
  gap?: number;
  /** Grow delay per bar (default 45ms up to 10 bars, else 12ms). */
  stagger?: number;
  format?: (v: number) => string;
  active?: number | null;
  onActiveChange?: (i: number | null) => void;
  className?: string;
  "aria-label"?: string;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  const [own, setOwn] = React.useState<number | null>(null);
  const hc = activeProp !== undefined ? activeProp : own;
  const setActive = (i: number | null) => {
    setOwn(i);
    onActiveChange?.(i);
  };
  // Grow from the baseline on mount and on every new data set.
  const [pre, setPre] = React.useState(true);
  const sig = data.map((d) => d.value).join(",");
  React.useEffect(() => {
    if (motionOff(root.current)) {
      const a = requestAnimationFrame(() => setPre(false));
      return () => cancelAnimationFrame(a);
    }
    return frames(() => setPre(true), wait, () => setPre(false));
  }, [sig]);

  const n = data.length;
  const px = W / Math.max(1, n);
  // The gap never takes more than 40% of a bar's slot, so many bars stay bars (never negative widths).
  const g = Math.min(gap ?? (n <= 10 ? 22 : 4), px * 0.4);
  const dl = stagger ?? (n <= 10 ? 45 : 12);
  // A positive, finite scale and 1–20 gridlines, whatever was passed.
  const top = Number.isFinite(yMax) && yMax > 0 ? yMax : data.reduce((m, d) => (Number.isFinite(d.value) && d.value > m ? d.value : m), 1);
  const tickCount = Number.isFinite(yTicks) ? Math.min(20, Math.max(1, Math.round(yTicks))) : 4;
  const y = (v: number) => H - (Math.max(0, Math.min(top, Number.isFinite(v) ? v : 0)) / top) * H;
  const avg = data.reduce((a, d) => a + (Number.isFinite(d.value) ? d.value : 0), 0) / Math.max(1, n);
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => (top / tickCount) * i);
  const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;

  return (
    <div {...NOTCHSET_ROOT} ref={root} data-slot="bar-chart" className={cn("text-foreground", className)}>
      {unit && <div className="mb-2 flex justify-end font-mono text-[10px] tracking-[0.12em] text-muted-foreground">{unit}</div>}
      <div className="relative">
        <svg role="img" aria-label={ariaLabel} viewBox={`0 0 ${VW} ${VH}`} width="100%" className="block overflow-visible" onMouseLeave={() => setActive(null)}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1="0" y1={y(v)} x2={W} y2={y(v)} strokeWidth="1" className="stroke-[var(--notchset-rule,var(--border))]" />
              <line x1={W} y1={y(v)} x2={W + 5} y2={y(v)} strokeWidth="1" className="stroke-[var(--notchset-control-edge,var(--input))]" />
            </g>
          ))}
          {data.map((d, i) => {
            const h = H - y(d.value);
            const dim = hc != null && hc !== i;
            return (
              <rect
                key={i}
                x={(i * px + g / 2).toFixed(1)}
                width={(px - g).toFixed(1)}
                strokeWidth="1"
                className={cn(
                  d.outline ? "fill-background" : dim ? "fill-[var(--notchset-control-edge,var(--input))]" : "fill-foreground",
                  d.outline ? (dim ? "stroke-[var(--notchset-control-edge,var(--input))]" : "stroke-foreground") : "stroke-none",
                )}
                style={{ y: pre ? H : H - h, height: pre ? 0 : h, transition: pre ? "none" : `y 640ms ${ROLL} ${i * dl}ms, height 640ms ${ROLL} ${i * dl}ms, fill 140ms linear, stroke 140ms linear` }}
              />
            );
          })}
          <line x1="0" y1={H + 0.5} x2={W} y2={H + 0.5} strokeWidth="1" className="stroke-foreground" />
          {average && (
            <g className="pointer-events-none" style={{ transform: `translateY(${y(avg)}px)`, transition: `transform 520ms ${GLIDE}` }}>
              <line x1="0" y1="0" x2={W} y2="0" strokeWidth="1" strokeDasharray="3 3" className="stroke-foreground" />
            </g>
          )}
          {data.map((d, i) => (
            <line key={i} x1={i * px + px / 2} y1={H + 1} x2={i * px + px / 2} y2={d.label ? H + 6 : H + 3.5} strokeWidth="1" className="stroke-[var(--notchset-control-edge,var(--input))]" />
          ))}
          {data.map((_, i) => (
            <rect key={i} x={i * px} y="0" width={px} height={H} fill="transparent" onMouseEnter={() => setActive(i)} />
          ))}
        </svg>
        <ChartTable caption={ariaLabel} head={["Label", unit ?? "Value"]} rows={data.map((d, k) => [d.label ? `${d.label}${d.sub ? ` ${d.sub}` : ""}` : `Bar ${k + 1}`, format(d.value)])} />
        <div aria-hidden className="pointer-events-none absolute inset-0 font-mono text-[11px] tracking-[0.04em] whitespace-nowrap">
          {ticks.map((v) => (
            <span key={v} className="absolute -translate-y-1/2 text-muted-foreground" style={{ left: "93.8%", top: pct(y(v), VH) }}>
              {v ? format(v) : "0"}
            </span>
          ))}
          {data.map((d, i) =>
            d.label ? (
              <span key={i} className="absolute flex -translate-x-1/2 flex-col items-center gap-0.5" style={{ left: pct(i * px + px / 2, VW), top: "86.5%" }}>
                <span className={cn("font-medium", hc === i ? "text-foreground" : "text-muted-foreground")}>{d.label}</span>
                {d.sub && <span className="text-muted-foreground">{d.sub}</span>}
              </span>
            ) : null,
          )}
          {average && (
            <span className="absolute -right-0.5 flex h-4 -translate-y-1/2 items-center border border-solid border-foreground bg-background px-[5px] text-[10px] font-medium" style={{ top: pct(y(avg), VH), transition: `top 520ms ${GLIDE}` }}>
              AVG {format(avg)}
            </span>
          )}
          <span
            className="absolute -translate-x-1/2 -translate-y-full font-medium"
            style={{
              left: hc != null ? pct(hc * px + px / 2, VW) : "0%",
              top: hc != null ? pct(y(data[hc]?.value ?? 0) - 4, VH) : "0%",
              opacity: hc != null ? 1 : 0,
              transition: `left 220ms ${GLIDE}, top 220ms ${GLIDE}, opacity 120ms linear`,
            }}
          >
            {hc != null && data[hc] ? format(data[hc].value) : ""}
          </span>
        </div>
      </div>
    </div>
  );
}

export { BarChart };
