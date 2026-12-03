"use client";

/**
 * Animated Counter (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/animated-counter
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Animated Counter (one file for both builds). A big total whose digits roll
 * (ones first, 620ms), the last increment rolling under it, and an optional strip of recent
 * increments as lollipops that settle (320ms), the newest hollow. Update at most once a second.
 */

const SETTLE = "cubic-bezier(.34,1.3,.5,1)";

function AnimatedCounter({ value, last, lastLabel = "IN THE LAST UPDATE", size = 54, className }: { value: number; /** The latest increment. */ last?: number; lastLabel?: string; size?: number; className?: string }) {
  const text = Math.round(value).toLocaleString("en-US");
  // The digits roll in boxes of a set height, so the size is fitted to the width in JS: `size` is the
  // largest it gets, and on a narrow screen it steps down until the number fits (never off the edge).
  const [width, setWidth] = React.useState<number | null>(null);
  const box = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(([e]) => setWidth(e?.contentRect.width ?? null));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Light numerals advance about 0.62em each; separators are narrower but count the same, to stay safe.
  const fit = width ? Math.max(24, Math.min(size, Math.floor(width / (text.length * 0.62)))) : size;
  return (
    <div {...NOTCHSET_ROOT} data-slot="animated-counter" className={cn("flex flex-col gap-2.5 text-foreground", className)}>
      <div ref={box} aria-live="polite" className="flex min-w-0">
        <span style={{ fontSize: fit }} className="flex">
          <RollingLabel text={text} height={Math.round(fit * 1.11)} className="text-[length:inherit] font-light" />
        </span>
      </div>
      <span className="flex h-3 items-center gap-1.5 font-mono text-[10px] tracking-[0.08em] text-muted-foreground transition-opacity duration-200 ease-linear" style={{ opacity: last ? 1 : 0 }}>
        <RollingLabel text={(last ?? 0) < 0 ? String(last) : `+${last ?? 0}`} height={12} className="text-[10px] text-foreground" />
        {lastLabel}
      </span>
    </div>
  );
}

/** The last increments as lollipops; the newest is hollow. */
function IncrementStrip({ values, max, className }: { values: readonly number[]; max?: number; className?: string }) {
  // At most 60 lollipops (the latest), finite and non-negative, on a positive scale.
  const shown = values.slice(-60).map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const top = max !== undefined && Number.isFinite(max) && max > 0 ? max : shown.reduce((a, v) => Math.max(a, v), 1);
  const step = 300 / Math.max(1, shown.length);
  return (
    <svg aria-hidden viewBox="0 0 300 40" width="300" height="40" className={cn("min-w-0 flex-1 overflow-visible", className)}>
      <line x1="0" y1="36.5" x2="300" y2="36.5" className="stroke-[var(--notchset-rule,var(--border))]" />
      {shown.map((v, i) => {
        const h = Math.min(1, v / top) * 30;
        const x = i * step + step / 2;
        const last = i === shown.length - 1;
        return (
          <g key={i}>
            <rect x={x - 0.5} width="1" className={last ? "fill-foreground" : "fill-[var(--notchset-control-edge,var(--input))]"} style={{ y: 36 - h, height: h, transition: `y 320ms ${SETTLE}, height 320ms ${SETTLE}` }} />
            <circle cx={x} strokeWidth="1" className={cn("stroke-foreground", last ? "fill-background" : "fill-foreground")} style={{ cy: 36 - h, r: last ? 3 : 2, transition: `cy 320ms ${SETTLE}` }} />
          </g>
        );
      })}
    </svg>
  );
}

export { AnimatedCounter, IncrementStrip };
