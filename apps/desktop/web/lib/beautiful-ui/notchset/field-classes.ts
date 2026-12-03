import { cn } from "@/lib/utils";

/*
 * Notchset field classes, server-safe (no client directive), so the bare Input and Textarea keep
 * their look in server components. The focus is a 2px ink trace drawn along the bottom edge from the
 * left, never a ring; invalid keeps a signal trace drawn; forced colors get a system outline.
 */

/** The focus trace and states, as utilities on the element itself (no wrapper needed). */
const TRACE =
  "bg-no-repeat [background-image:linear-gradient(var(--foreground),var(--foreground))] [background-position:left_bottom] [background-size:0_2px] focus:[background-size:100%_2px] aria-invalid:[background-image:linear-gradient(var(--notchset-signal,var(--destructive)),var(--notchset-signal,var(--destructive)))] aria-invalid:[background-size:100%_2px] forced-colors:focus:outline forced-colors:focus:outline-2 forced-colors:focus:outline-offset-2 forced-colors:focus:outline-[Highlight] transition-[border-color,background-size] duration-[140ms,200ms] ease-[linear,var(--notchset-ease-travel)] focus:duration-[140ms,300ms]";

export const inputClass = cn(
  "flex h-10 w-full min-w-0 border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background px-3 py-0 font-mono text-[13px] tracking-[0.01em] text-foreground outline-none",
  "caret-[var(--notchset-signal,var(--destructive))] selection:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_18%,transparent))] placeholder:text-muted-foreground",
  "hover:border-foreground focus:border-foreground aria-invalid:border-[var(--notchset-signal-text,var(--destructive))]",
  "disabled:cursor-not-allowed disabled:border-[var(--notchset-rule,var(--border))] disabled:opacity-40",
  "file:inline-flex file:h-full file:border-0 file:bg-transparent file:font-mono file:text-[11px] file:font-medium file:tracking-[0.07em] file:text-foreground file:uppercase",
  "pointer-coarse:h-11",
  TRACE,
);

export const textareaClass = cn(
  "flex field-sizing-content min-h-24 w-full border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background px-3 pt-[11px] pb-1.5 font-sans text-sm leading-[1.5] text-foreground outline-none",
  "caret-[var(--notchset-signal,var(--destructive))] selection:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_18%,transparent))] placeholder:text-muted-foreground",
  "hover:border-foreground focus:border-foreground aria-invalid:border-[var(--notchset-signal-text,var(--destructive))]",
  "disabled:cursor-not-allowed disabled:border-[var(--notchset-rule,var(--border))] disabled:opacity-40",
  TRACE,
);

