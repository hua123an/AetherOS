"use client";

/**
 * Text Shimmer (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/text-shimmer
 * MIT licensed: free to use, change and share.
 */

import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/root";

/*
 * Notchset Text Shimmer, "working text" (no primitive, one file for both builds). Not a
 * gradient: one letter at a time brightens from muted to ink and back, the brightening travelling
 * left to right (1900ms loop, 42ms a letter). Inactive, the text sits still in ink. Under reduced
 * motion the wave stops.
 */

function TextShimmer({ children, active = true, speed = 42, className }: { children: string; active?: boolean; speed?: number; className?: string }) {
  if (!active) return <span data-slot="text-shimmer" className={cn("text-foreground", className)}>{children}</span>;
  // Screen readers read the text once, as ordinary text; only the letter wave is hidden from them. The
  // Notchset root stops the wave under reduced motion and inside data-motion="off".
  return (
    <span {...NOTCHSET_ROOT} data-slot="text-shimmer" className={cn("text-muted-foreground", className)}>
      <span className="sr-only">{children}</span>
      <span aria-hidden>
        {[...children].map((ch, i) => (
          <span key={i} className="motion-safe:animate-[notchset-wave_1900ms_linear_infinite]" style={{ animationDelay: `${i * speed}ms` }}>
            {ch}
          </span>
        ))}
      </span>
    </span>
  );
}

export { TextShimmer };
