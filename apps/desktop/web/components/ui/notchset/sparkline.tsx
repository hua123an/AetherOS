"use client";

/**
 * Sparkline (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/sparkline
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { ChartTable } from "@/lib/beautiful-ui/notchset/chart-table";
import { NOTCHSET_ROOT, GLIDE } from "@/lib/beautiful-ui/notchset/instrument";
import { pct, resample, smoothPath } from "@/lib/beautiful-ui/notchset/chart-geometry";

/*
 * Notchset Sparkline (hand-built SVG, one file for both builds). Always 40 points,
 * interpolated, on a scale fitted to the window with room above and below (max(floor, 35% of range)),
 * so the MAX label sits above its hollow node and MIN below, pinned inward near the ends. A 1.6px ink
 * line with no fill on a ticked baseline, an end node with a halo, and a scrub that walks the node
 * along the line (90ms) with a dashed guide. Range changes morph the line (640ms).
 */

const N = 40;
const W = 440;
const H = 120;
const VH = 150;

function Sparkline({
  values,
  format = (v: number) => v.toFixed(1),
  pad = 0.3,
  scaleLabel = (lo: number, hi: number) => `${format(lo)} – ${format(hi)} SCALE`,
  onScrub,
  className,
  "aria-label": ariaLabel = "Sparkline",
}: {
  /** The window's values, oldest first (resampled to 40 points). */
  values: readonly number[];
  format?: (v: number) => string;
  /** The least room above and below the line, in value units. */
  pad?: number;
  scaleLabel?: ((lo: number, hi: number) => string) | null;
  /** The scrubbed point (0–39), or null when the pointer leaves. */
  onScrub?: (index: number | null, value: number | null) => void;
  className?: string;
  "aria-label"?: string;
}) {
  const [hover, setHover] = React.useState(-1);
  // No values (loading, or nothing yet): an empty, named frame, never a line of invented zeros.
  if (!values.length) return <div {...NOTCHSET_ROOT} role="img" aria-label={`${ariaLabel}: no data`} data-slot="sparkline" className={cn("h-[52px] text-foreground", className)} />;
  const d = resample(values, N);
  const mn = Math.min(...d);
  const mx = Math.max(...d);
  const p = Math.max(pad, (mx - mn) * 0.35);
  const lo = mn - p;
  const hi = mx + p;
  const x = (b: number) => (b / (N - 1)) * W;
  // A constant series with no pad has hi === lo: it draws flat through the middle instead of NaN.
  const y = (v: number) => (hi > lo ? H - ((v - lo) / (hi - lo)) * H : H / 2);
  const imin = d.indexOf(mn);
  const imax = d.indexOf(mx);
  const k = hover >= 0 ? hover : N - 1;
  const pin = (i: number) => (x(i) < 30 ? "0" : x(i) > W - 30 ? "-100%" : "-50%");
  return (
    <div {...NOTCHSET_ROOT} data-slot="sparkline" className={cn("text-foreground", className)}>
      <div className="relative">
      <svg
        role="img"
        aria-label={`${ariaLabel}: from ${format(d[0]!)} to ${format(d.at(-1)!)}, min ${format(mn)}, max ${format(mx)}`}
        viewBox={`0 0 ${W} ${VH}`}
        width="100%"
        className="block cursor-crosshair overflow-visible"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const b = Math.round(((e.clientX - r.left) / r.width) * (N - 1));
          if (b !== hover && b >= 0 && b < N) {
            setHover(b);
            onScrub?.(b, d[b]!);
          }
        }}
        onMouseLeave={() => {
          setHover(-1);
          onScrub?.(null, null);
        }}
      >
        <line x1="0" y1={H + 0.5} x2={W} y2={H + 0.5} className="stroke-foreground" />
        {Array.from({ length: 21 }, (_, q) => (
          <line key={q} x1={(q / 20) * W} y1={H + 1} x2={(q / 20) * W} y2={q % 5 === 0 ? H + 12 : H + 8} className="stroke-[var(--notchset-control-edge,var(--input))]" />
        ))}
        <path fill="none" strokeWidth="1.6" strokeLinejoin="round" className="stroke-foreground" style={{ d: `path("${smoothPath(d.map((v, b) => [x(b), y(v)] as const))}")`, transition: `d 640ms ${GLIDE}` } as React.CSSProperties} />
        {[imin, imax].map((i, j) => (
          <circle key={j} cx={x(i)} cy={y(d[i]!)} r="2.4" strokeWidth="1.2" className="fill-background stroke-foreground" />
        ))}
        {hover >= 0 && <line x1={x(hover)} y1="0" x2={x(hover)} y2={H} strokeDasharray="2 3" className="stroke-[var(--notchset-control-edge,var(--input))]" />}
        <circle r="4.5" strokeWidth="2" className="fill-foreground stroke-background" style={{ cx: x(k), cy: y(d[k]!), transition: hover >= 0 ? "cx 90ms linear, cy 90ms linear" : `cx 640ms ${GLIDE}, cy 640ms ${GLIDE}` }} />
      </svg>
      <ChartTable caption={ariaLabel} head={["Point", "Value"]} rows={values.map((v, k) => [k + 1, format(v)])} />
      <div aria-hidden className="pointer-events-none absolute inset-0 font-mono text-[10px] tracking-[0.08em] whitespace-nowrap text-muted-foreground">
        <span className="absolute" style={{ left: pct(x(imax), W), top: pct(y(mx), VH), transform: `translate(${pin(imax)}, calc(-100% - 9px))` }}>
          MAX {format(mx)}
        </span>
        <span className="absolute" style={{ left: pct(x(imin), W), top: pct(y(mn), VH), transform: `translate(${pin(imin)}, 9px)` }}>
          MIN {format(mn)}
        </span>
        {scaleLabel && <span className="absolute end-0 top-full mt-1.5 text-[10px] tracking-[0.1em]">{scaleLabel(lo, hi)}</span>}
      </div>
      </div>
    </div>
  );
}

export { Sparkline };
