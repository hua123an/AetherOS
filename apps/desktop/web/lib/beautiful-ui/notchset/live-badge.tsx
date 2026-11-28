"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, Scanner, GLIDE } from "@/lib/beautiful-ui/notchset/instrument";
import { badgeVariants } from "@/components/ui/notchset/badge";

/*
 * Notchset LiveBadge: a badge walking through states. Its width is measured to fit
 * each label and glides (420ms); labels roll past each other; the ring and scanner cross-fade and the
 * filled node pops in (340ms, +160ms); colours cross-fade (220ms).
 */

const ROLL = "cubic-bezier(.34,1.15,.5,1)";
const POP = "cubic-bezier(.34,1.9,.5,1)";

/** A badge that moves through states; tones per state, labels measured so the width fits each one. */
function LiveBadge({ states, value, className }: { states: readonly { label: string; tone: "review" | "running" | "ready" | "attention" }[]; value: number; className?: string }) {
  const measure = React.useRef<HTMLSpanElement>(null);
  const [widths, setWidths] = React.useState<number[] | null>(null);
  React.useLayoutEffect(() => {
    const m = measure.current;
    if (!m) return;
    let live = true;
    const read = () => live && setWidths([...m.children].map((c) => c.getBoundingClientRect().width));
    read();
    void document.fonts?.ready.then(read);
    return () => {
      live = false;
    };
  }, [states]);
  // An out-of-range or fractional value shows the nearest state; no states, no badge.
  const at = Math.min(Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0)), states.length - 1);
  const s = states[at];
  if (!s) return null;
  const measured = widths?.[at];
  const w = measured === undefined ? undefined : Math.ceil(24 + measured - 0.72 + 7 + 2);
  return (
    <span
      {...NOTCHSET_ROOT}
      role="status"
      aria-live="polite"
      aria-label={s.label}
      data-slot="live-badge"
      data-tone={s.tone}
      className={cn(badgeVariants({ variant: null, tone: s.tone }), "relative overflow-hidden", className)}
      style={{ width: w, transition: `width 420ms ${GLIDE}, background-color 220ms linear, border-color 220ms linear, color 220ms linear` }}
    >
      <span ref={measure} aria-hidden className="invisible absolute start-0 top-0 flex whitespace-pre">
        {states.map((x) => (
          <span key={x.label}>{x.label}</span>
        ))}
      </span>
      <span aria-hidden className="relative flex size-[9px] flex-none items-center justify-center">
        <span className="absolute inset-0 flex items-center justify-center transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)" style={{ opacity: s.tone === "review" ? 1 : 0 }}>
          <svg width="7" height="7" viewBox="0 0 7 7">
            <circle cx="3.5" cy="3.5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        </span>
        <span className="absolute inset-0 flex items-end justify-center transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)" style={{ opacity: s.tone === "running" ? 1 : 0 }}>
          <Scanner height={9} />
        </span>
        <svg width="7" height="7" viewBox="0 0 7 7" className="absolute overflow-visible">
          <circle
            cx="3.5"
            cy="3.5"
            className={s.tone === "attention" ? "fill-[var(--notchset-signal,var(--destructive))]" : "fill-current"}
            style={{ r: s.tone === "ready" || s.tone === "attention" ? 3.5 : 0, transition: s.tone === "ready" || s.tone === "attention" ? `r 340ms ${POP} 160ms` : "r 120ms linear" }}
          />
        </svg>
      </span>
      <span aria-hidden className="grid">
        {states.map((x, i) => (
          <span key={x.label} className="[grid-area:1/1]" style={{ transform: `translateY(${i === at ? 0 : i < at ? -110 : 110}%)`, transition: `transform 420ms ${ROLL} ${i === at ? 60 : 0}ms` }}>
            {x.label}
          </span>
        ))}
      </span>
    </span>
  );
}

export { LiveBadge };
