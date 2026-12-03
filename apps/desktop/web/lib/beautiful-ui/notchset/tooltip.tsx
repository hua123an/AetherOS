"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/*
 * Notchset Tooltip, shared by both builds. An ink tag (up to 220px, Archivo 12.5/1.45 on
 * on-ink) with an optional mono kicker, joined to its trigger by a 9px leader and a round 6px pointer.
 * It opens after 320ms of hover, or on focus, rising 4px into place (300ms, after 90ms) as it fades
 * in; it fades out in 80ms. The info key is the designed trigger: its "i" grows and its dot blooms.
 */

export const tooltipContentClass = cn(
  "relative z-50 w-max max-w-[220px] bg-primary px-[11px] py-[9px] text-start font-sans text-[13px] leading-[1.45] text-primary-foreground",
  "motion-safe:data-[side=top]:data-[open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift_300ms_var(--notchset-ease-key-up)_90ms_both] motion-safe:data-[side=bottom]:data-[open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift-down_300ms_var(--notchset-ease-key-up)_90ms_both]",
  "motion-safe:data-[side=top]:data-[state=delayed-open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift_300ms_var(--notchset-ease-key-up)_90ms_both] motion-safe:data-[side=bottom]:data-[state=delayed-open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift-down_300ms_var(--notchset-ease-key-up)_90ms_both]",
  "motion-safe:data-[side=top]:data-[state=instant-open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift_300ms_var(--notchset-ease-key-up)_90ms_both] motion-safe:data-[side=bottom]:data-[state=instant-open]:animate-[notchset-fade-in_140ms_linear_90ms_both,notchset-lift-down_300ms_var(--notchset-ease-key-up)_90ms_both]",
  "motion-safe:data-[closed]:animate-[notchset-fade-out_80ms_linear_both] motion-safe:data-[state=closed]:animate-[notchset-fade-out_80ms_linear_both]",
);

/** The mono line under the text: `ASK MAYA KERR · OWNER`. */
export function TooltipKicker({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="tooltip-kicker"
      className={cn("mt-[5px] block font-mono text-[10px] tracking-[0.12em] text-[color-mix(in_oklab,var(--primary-foreground)_62%,transparent)] uppercase", className)}
      {...props}
    />
  );
}

/**
 * The leader and pointer, drawn as the arrow so the primitive centres it on the trigger. Built for a
 * tag above its trigger (the pointer on the tag's edge, the line running down to the trigger).
 */
export function TooltipLeader({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span aria-hidden data-slot="tooltip-leader" className={cn("pointer-events-none relative block h-[9px] w-1.5", className)} {...props}>
      <span className="absolute start-[2.5px] top-0 h-[9px] w-px origin-bottom bg-primary motion-safe:animate-[notchset-leader-y_110ms_var(--notchset-ease-travel)_both]" />
      <span className="absolute start-0 -top-[3px] size-1.5 rounded-full bg-primary" />
    </span>
  );
}

/** The designed trigger's face: a 40px key with an "i" whose bar grows and whose dot blooms while open. */
export const tooltipInfoClass = cn(
  "group/tooltip-info flex size-10 cursor-help items-center justify-center border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background p-0 text-foreground transition-[border-color,background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) pointer-coarse:size-11",
  "data-[popup-open]:border-foreground data-[popup-open]:bg-accent data-[state=delayed-open]:border-foreground data-[state=delayed-open]:bg-accent data-[state=instant-open]:border-foreground data-[state=instant-open]:bg-accent",
);

export function TooltipInfoGlyph() {
  const open = "group-data-[popup-open]/tooltip-info:scale-y-100 group-data-[state=delayed-open]/tooltip-info:scale-y-100 group-data-[state=instant-open]/tooltip-info:scale-y-100";
  const bloom = "group-data-[popup-open]/tooltip-info:[r:1.1px] group-data-[state=delayed-open]/tooltip-info:[r:1.1px] group-data-[state=instant-open]/tooltip-info:[r:1.1px]";
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" className="overflow-visible">
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <line x1="8" y1="7" x2="8" y2="11.5" stroke="currentColor" strokeWidth="1.4" className={cn("origin-[8px_11.5px] scale-y-[.3] transition-transform duration-[260ms] ease-[cubic-bezier(.34,1.6,.5,1)]", open)} />
      <circle cx="8" cy="4.6" fill="currentColor" className={cn("[r:0.8px] transition-[r] duration-300 ease-[cubic-bezier(.34,1.9,.5,1)]", bloom)} />
    </svg>
  );
}

/**
 * True under a Notchset TooltipProvider. Inside one, tooltips take its delays (and Radix's shared
 * skip-delay); outside one, each tooltip keeps the 320ms default on its own.
 */
export const InTooltipProvider = React.createContext(false);
