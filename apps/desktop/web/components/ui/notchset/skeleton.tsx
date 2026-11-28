"use client";

/**
 * Skeleton (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/skeleton
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Skeleton (no primitive, one file for both builds). Every slot is a fixed
 * height holding both the real content and a rule-colour block thinner than the slot, so nothing
 * moves when data lands. While loading, one 1px sweep line with a 7px head crosses the card (1500ms).
 * Then the slots reveal top to bottom, left to right: each draws in (clip-path, 460ms, k × 60ms) as its
 * block fades (240ms, 140ms later). Reloading hides content at once and fades blocks back (k × 30ms).
 * Skeleton on its own is shadcn's plain block.
 */

const TRACE = "cubic-bezier(.7,0,.25,1)";
const LoadingContext = React.createContext(false);

/** shadcn's Skeleton: a plain rule-colour block. No pulse, no shimmer. */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="skeleton" className={cn("bg-[var(--notchset-rule,var(--border))]", className)} {...props} />;
}

/** The card: aria-busy while loading, with the sweep line, and the slots numbered for the reveal. */
function SkeletonRoot({ loading, sweep = true, stagger = 60, className, style, children, ref: refProp, ...props }: React.ComponentProps<"div"> & { loading: boolean; sweep?: boolean; stagger?: number }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const refs = useComposedRefs(ref, refProp);
  React.useLayoutEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>("[data-slot=skeleton-slot]").forEach((el, k) => el.style.setProperty("--k", String(k)));
  });
  return (
    <LoadingContext value={loading}>
      <div
        {...NOTCHSET_ROOT}
        ref={refs}
        data-slot="skeleton-root"
        aria-busy={loading}
        data-loading={loading || undefined}
        className={cn("relative overflow-hidden", className)}
        style={{ "--notchset-stagger": `${stagger}ms`, ...style } as React.CSSProperties}
        {...props}
      >
        {loading && sweep && (
          <span aria-hidden data-slot="skeleton-sweep" className="pointer-events-none absolute inset-y-0 start-0 z-[3] w-px bg-foreground/55 animate-[notchset-sweep_1500ms_cubic-bezier(.65,0,.35,1)_infinite] motion-reduce:hidden in-data-[motion=off]:hidden">
            <span className="absolute top-1.5 -left-[3px] size-[7px] rounded-full bg-foreground" />
          </span>
        )}
        {children}
      </div>
    </LoadingContext>
  );
}

/**
 * A slot: `height` is the content's, `bar` the block's (thinner, centred), `width` the block's (mirror
 * the content). `round` makes the block a circle of `bar`.
 */
function SkeletonSlot({ height, bar, width = "100%", round, className, children }: { height: number; bar: number; width?: number | string; round?: boolean; className?: string; children: React.ReactNode }) {
  const loading = React.useContext(LoadingContext);
  const k = "var(--k, 0)";
  return (
    <div data-slot="skeleton-slot" className={cn("relative min-w-0", className)} style={{ height }}>
      <div
        aria-hidden={loading || undefined}
        // Concealed while loading: hidden from assistive tech and out of the tab order.
        inert={loading || undefined}
        className="flex h-full min-w-0 items-center"
        style={{
          clipPath: loading ? "inset(0 100% 0 0)" : "inset(0 0 0 0)",
          opacity: loading ? 0 : 1,
          transition: loading ? "clip-path 0s, opacity 120ms linear" : `clip-path 460ms ${TRACE} calc(${k} * var(--notchset-stagger)), opacity 0s linear calc(${k} * var(--notchset-stagger))`,
        }}
      >
        {children}
      </div>
      <span
        aria-hidden
        data-slot="skeleton-block"
        className={cn("pointer-events-none absolute start-0 top-1/2 bg-[var(--notchset-rule,var(--border))]", round && "rounded-full")}
        style={{
          width: round ? bar : width,
          height: bar,
          marginTop: -bar / 2,
          opacity: loading ? 1 : 0,
          transition: loading ? `opacity 160ms linear calc(${k} * var(--notchset-stagger) / 2)` : `opacity 240ms linear calc(${k} * var(--notchset-stagger) + 140ms)`,
        }}
      />
    </div>
  );
}

export { Skeleton, SkeletonRoot, SkeletonSlot };
