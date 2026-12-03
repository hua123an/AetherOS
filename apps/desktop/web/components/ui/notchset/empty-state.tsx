"use client";

/**
 * Empty State (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/empty-state
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, frames, wait } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Empty State (one file for both builds). A crop-mark frame that settles from
 * 130% (460ms pop), a reticle ring that draws in (620ms, +160ms), its node and ticks fading in after,
 * then a condensed title, a line of body and your actions. Set `in` false to fade it up and away.
 */

const POP = "cubic-bezier(.34,1.9,.5,1)";
const TRACE = "cubic-bezier(.7,0,.25,1)";
const SETTLE = "cubic-bezier(.34,1.3,.5,1)";

function EmptyState({ title, children, actions, in: shown = true, className }: { title: React.ReactNode; children?: React.ReactNode; actions?: React.ReactNode; /** False fades it out and lifts it 8px (it stays mounted, hidden from assistive tech). */ in?: boolean; className?: string }) {
  const [pre, setPre] = React.useState(true);
  React.useEffect(() => {
    return frames(wait, () => setPre(false));
  }, []);
  const ink = "linear-gradient(var(--foreground),var(--foreground))";
  return (
    <div
      {...NOTCHSET_ROOT}
      data-slot="empty-state"
      aria-hidden={!shown || undefined}
      inert={!shown}
      className={cn("flex flex-col items-center gap-4 text-center text-foreground", className)}
      style={{ opacity: shown ? 1 : 0, transform: `translateY(${shown ? 0 : -8}px)`, pointerEvents: shown ? "auto" : "none", transition: `opacity 240ms linear, transform 460ms ${SETTLE}` }}
    >
      <div className="relative flex size-[76px] items-center justify-center">
        <span
          aria-hidden
          className="absolute inset-0 bg-no-repeat"
          style={{
            background: [`${ink} top left/10px 1px`, `${ink} top left/1px 10px`, `${ink} top right/10px 1px`, `${ink} top right/1px 10px`, `${ink} bottom left/10px 1px`, `${ink} bottom left/1px 10px`, `${ink} bottom right/10px 1px`, `${ink} bottom right/1px 10px`].join(", "),
            backgroundRepeat: "no-repeat",
            transform: `scale(${pre ? 1.3 : 1})`,
            opacity: pre ? 0 : 1,
            transition: pre ? "none" : `transform 460ms ${POP}, opacity 200ms linear`,
          }}
        />
        <svg aria-hidden width="40" height="40" viewBox="0 0 40 40" className="overflow-visible">
          <circle cx="20" cy="20" r="12" fill="none" strokeWidth="1.2" strokeDasharray="80" className="stroke-foreground" style={{ strokeDashoffset: pre ? 80 : 0, transition: pre ? "none" : `stroke-dashoffset 620ms ${TRACE} 160ms` }} />
          <circle cx="20" cy="20" r="3" className="fill-foreground" style={{ opacity: pre ? 0 : 1, transition: pre ? "none" : "opacity 200ms linear 620ms" }} />
          <path d="M20 2 V7 M20 33 V38 M2 20 H7 M33 20 H38" strokeWidth="1" className="stroke-[var(--notchset-control-edge,var(--input))]" style={{ opacity: pre ? 0 : 1, transition: pre ? "none" : "opacity 200ms linear 620ms" }} />
        </svg>
      </div>
      <span className="font-sans text-[32px] leading-[.95] font-extrabold uppercase [font-stretch:62%]">{title}</span>
      {children && <span className="max-w-[34ch] font-sans text-sm leading-[1.55] text-pretty text-muted-foreground">{children}</span>}
      {actions && <div className="mt-1 flex gap-2.5">{actions}</div>}
    </div>
  );
}

export { EmptyState };
