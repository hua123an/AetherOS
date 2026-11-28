"use client";

/**
 * Donut Chart (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/donut-chart
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, GLIDE, frames, wait } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Donut Chart (hand-built SVG, one file for both builds). A segmented ring
 * (r80, 18px, butt caps, 0.9-unit gaps) on a ruler of 40 ticks, in ink tones and patterns that each
 * reach 3:1: ink, muted, edge, 45° hatch, dots, −45° muted hatch. Shares use the largest remainder,
 * so they total 100%. Segments sweep in, and morph when the data changes (760ms, 50ms apart).
 * Hovering a segment or a legend row widens it and fades the others; the centre reads it out.
 */

const SETTLE = "cubic-bezier(.34,1.3,.5,1)";
const GAP = 0.9;

/** Whole percentages that total exactly 100 (largest remainder). */
export function shares(values: readonly number[]) {
  const sum = values.reduce((a, b) => a + b, 0) || 1;
  const raw = values.map((v) => (v / sum) * 100);
  const out = raw.map(Math.floor);
  let rem = 100 - out.reduce((a, b) => a + b, 0);
  raw
    .map((v, i) => [v - Math.floor(v), i] as const)
    .sort((a, b) => b[0] - a[0])
    .forEach(([, i]) => {
      if (rem > 0) {
        out[i]!++;
        rem--;
      }
    });
  return { raw, pct: out };
}

function DonutChart({
  data,
  unit = "",
  digits = 1,
  label = "ALL",
  caption = "TOTAL",
  className,
  "aria-label": ariaLabel = "Donut chart",
}: {
  data: readonly { label: string; value: number }[];
  /** After the centre value (M, K). */
  unit?: string;
  digits?: number;
  /** The centre's label at rest. */
  label?: string;
  /** The centre's caption at rest; hovering shows the share. */
  caption?: string;
  className?: string;
  "aria-label"?: string;
}) {
  const id = React.useId().replace(/:/g, "");
  const root = React.useRef<HTMLDivElement>(null);
  const [hoverAt, setHover] = React.useState<number | null>(null);
  // A hovered segment that the data no longer has reads as no hover.
  const hover = hoverAt != null && hoverAt < data.length ? hoverAt : null;
  const places = Number.isInteger(digits) ? Math.min(6, Math.max(0, digits)) : 1;
  const [pre, setPre] = React.useState(true);
  React.useEffect(() => {
    return frames(wait, () => setPre(false));
  }, []);
  const values = data.map((d) => d.value);
  const sum = values.reduce((a, b) => a + b, 0);
  const { raw, pct } = shares(values);
  const fills = ["var(--foreground)", "var(--muted-foreground)", "var(--notchset-control-edge,var(--input))", `url(#${id}-hi)`, `url(#${id}-hx)`, `url(#${id}-he)`];
  // A zero is drawn as nothing (never as a sliver of share it doesn't have).
  const segs = raw.map((r, i) => ({ st: raw.slice(0, i).reduce((a, b) => a + b, 0), len: r > 0 ? Math.max(0.2, r - GAP) : 0 }));
  const widest = Math.max(0, ...raw);

  return (
    <div {...NOTCHSET_ROOT} ref={root} data-slot="donut-chart" className={cn("text-foreground", className)} onMouseLeave={() => setHover(null)}>
      <div className="flex justify-center pt-[18px] pb-2">
        <div className="relative size-[220px]">
          <svg role="img" aria-label={`${ariaLabel}: ${data.map((d, i) => `${d.label} ${pct[i]}%`).join(", ")}`} viewBox="0 0 220 220" width="220" height="220" className="overflow-visible">
            <defs>
              <pattern id={`${id}-hi`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="5" height="5" className="fill-background" />
                <rect width="2" height="5" className="fill-foreground" />
              </pattern>
              <pattern id={`${id}-hx`} width="5" height="5" patternUnits="userSpaceOnUse">
                <rect width="5" height="5" className="fill-background" />
                <circle cx="2.5" cy="2.5" r="1.3" className="fill-foreground" />
              </pattern>
              <pattern id={`${id}-he`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
                <rect width="5" height="5" className="fill-background" />
                <rect width="1.6" height="5" className="fill-muted-foreground" />
              </pattern>
            </defs>
            {Array.from({ length: 40 }, (_, k) => {
              const a = -Math.PI / 2 + (k / 40) * Math.PI * 2;
              const maj = k % 10 === 0;
              const r1 = maj ? 106 : 102;
              return <line key={k} x1={110 + 98 * Math.cos(a)} y1={110 + 98 * Math.sin(a)} x2={110 + r1 * Math.cos(a)} y2={110 + r1 * Math.sin(a)} strokeWidth="1" className={maj ? "stroke-foreground" : "stroke-[var(--notchset-control-edge,var(--input))]"} />;
            })}
            <circle cx="110" cy="110" r="80" fill="none" strokeWidth="1" className="stroke-[var(--notchset-rule,var(--border))]" />
            <g transform="rotate(-90 110 110)">
              {segs.map((g, i) => (
                <circle
                  key={i}
                  cx="110"
                  cy="110"
                  r="80"
                  fill="none"
                  pathLength={100}
                  strokeLinecap="butt"
                  stroke={fills[i % fills.length]}
                  onMouseEnter={() => setHover(i)}
                  style={{
                    strokeDasharray: pre ? "0 100" : `${g.len.toFixed(2)} ${(100 - g.len).toFixed(2)}`,
                    strokeDashoffset: pre ? 0 : -g.st - GAP / 2,
                    strokeWidth: hover === i ? 26 : 18,
                    opacity: hover != null && hover !== i ? 0.3 : 1,
                    transition: pre ? "none" : `stroke-dasharray 760ms ${GLIDE} ${i * 50}ms, stroke-dashoffset 760ms ${GLIDE} ${i * 50}ms, stroke-width 240ms ${SETTLE}, opacity 160ms linear`,
                  }}
                />
              ))}
            </g>
          </svg>
          <div aria-hidden className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
            <span className="font-mono text-[10px] font-medium tracking-[0.14em] whitespace-nowrap">{hover != null ? data[hover]!.label.toUpperCase() : label}</span>
            <span className="mt-2 flex items-baseline gap-0.5">
              <RollingLabel text={(hover != null ? values[hover]! : sum).toFixed(places)} height={34} className="text-[30px] font-light tracking-[-0.02em]" />
              {unit && <span className="font-mono text-[13px] text-muted-foreground">{unit}</span>}
            </span>
            <span className="mt-[9px] mb-2 h-px w-[18px] bg-[var(--notchset-control-edge,var(--input))]" />
            <span className="font-mono text-[10px] tracking-[0.12em] whitespace-nowrap text-muted-foreground">{hover != null ? `${pct[hover]}% OF ${caption}` : caption}</span>
          </div>
        </div>
      </div>
      <div className="px-2 pt-1 pb-2.5">
        {data.map((d, i) => (
          <div
            key={d.label}
            onMouseEnter={() => setHover(i)}
            className={cn("grid h-[34px] grid-cols-[16px_92px_minmax(0,1fr)_64px_40px] items-center gap-2.5 px-2 transition-[background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade)", hover === i && "bg-[var(--notchset-faceplate,var(--muted))]")}
          >
            <svg aria-hidden width="12" height="12" viewBox="0 0 12 12">
              <rect x=".5" y=".5" width="11" height="11" fill={fills[i % fills.length]} strokeWidth="1" className="stroke-foreground" />
            </svg>
            <span className="truncate font-sans text-[13px]">{d.label}</span>
            <span className="relative h-[3px] bg-[var(--notchset-rule,var(--border))]">
              <span className="absolute inset-y-0 start-0 bg-foreground" style={{ width: `${(widest ? (raw[i]! / widest) * 100 : 0).toFixed(1)}%`, transition: `width 640ms ${GLIDE} ${i * 50}ms` }} />
            </span>
            <span className="flex justify-end text-muted-foreground">
              <RollingLabel text={`${d.value.toFixed(places)}${unit}`} height={12} delay={i * 60} className="text-[11px] font-normal" />
            </span>
            <span className="flex justify-end">
              <RollingLabel text={`${pct[i]}%`} height={12} delay={i * 60} className="text-[11px]" />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export { DonutChart };
