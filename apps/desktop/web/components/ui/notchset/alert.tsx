import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/root";

/*
 * Notchset Alert (no primitive, one file for both builds). shadcn's Alert, same parts, in
 * Notchset: a 3px rail on the leading edge, a 13px state node, a mono kicker over the title, and a
 * meta row with a budget ruler (track, fill, node and threshold tick) that wraps rather than touch
 * the action. Warn is signal: tint ground, signal rail and node, role="alert". Ok and info are ink
 * on paper, role="status". Changing tone crossfades its colours over 300ms; the ruler glides 620ms.
 */

type Tone = "warn" | "ok" | "info";

function Alert({
  className,
  tone: toneProp,
  variant,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  /** warn (signal), ok (resolved) or info. */
  tone?: Tone;
  /** shadcn's variant: destructive is warn, default is info. */
  variant?: "default" | "destructive";
}) {
  const tone: Tone = toneProp ?? (variant === "destructive" ? "warn" : "info");
  // The text stacks in one column; actions sit at the end of the row (they wrap under it when narrow).
  const all = React.Children.toArray(children);
  const isAction = (c: React.ReactNode) => React.isValidElement(c) && c.type === AlertAction;
  const actions = all.filter(isAction);
  const text = all.filter((c) => !isAction(c));
  return (
    <div
      {...NOTCHSET_ROOT}
      data-slot="alert"
      data-tone={tone}
      role={tone === "warn" ? "alert" : "status"}
      className={cn(
        "group/alert relative flex w-full max-w-[600px] flex-wrap items-center gap-x-7 gap-y-2.5 border border-solid py-4 ps-5 pe-4 text-start text-foreground",
        "transition-[border-color,background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade)",
        "border-[var(--notchset-control-edge,var(--input))] bg-background data-[tone=warn]:border-[var(--notchset-signal-text,var(--destructive))] data-[tone=warn]:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_12%,var(--background)))]",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className="absolute -top-px -bottom-px -start-px w-[3px] bg-foreground transition-[background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-data-[tone=warn]/alert:bg-[var(--notchset-signal,var(--destructive))]"
      />
      <svg aria-hidden width="13" height="13" viewBox="0 0 13 13" className="flex-none self-center overflow-visible">
        <circle
          cx="6.5"
          cy="6.5"
          r="5"
          fill="none"
          strokeWidth="1"
          className="stroke-foreground transition-[stroke] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-data-[tone=warn]/alert:stroke-[var(--notchset-signal,var(--destructive))]"
        />
        <circle
          cx="6.5"
          cy="6.5"
          className="fill-foreground [r:2.6px] transition-[r,fill] duration-[400ms,300ms] ease-[cubic-bezier(.34,1.9,.5,1),linear] group-data-[tone=warn]/alert:fill-[var(--notchset-signal,var(--destructive))] group-data-[tone=warn]/alert:[r:2px]"
        />
      </svg>
      <div className="flex min-w-[min(100%,220px)] flex-1 flex-col gap-[5px]">{text}</div>
      {actions}
    </div>
  );
}

/** The mono line above the title: `COST ALERT · PLANNER`. Signal text while warning. */
function AlertKicker({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="alert-kicker"
      className={cn(
        "m-0 font-mono text-[10px] tracking-[0.14em] whitespace-nowrap text-muted-foreground uppercase transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-data-[tone=warn]/alert:text-[var(--notchset-signal-text,var(--destructive))]",
        className,
      )}
      {...props}
    />
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="alert-title" className={cn("font-sans text-[14.5px] leading-[1.3] font-medium", className)} {...props} />;
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="alert-description" className={cn("font-sans text-[13px] leading-[1.5] text-muted-foreground [&_p]:m-0", className)} {...props} />;
}

/**
 * The meta row: a 160px budget ruler and its reading. The ruler shows `value` of `max` with a tick at
 * `threshold` (a fraction of max); the reading wraps under it on narrow widths.
 */
function AlertMeter({
  value,
  max = 100,
  threshold,
  label,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & { value: number; max?: number; threshold?: number; label?: string; children?: React.ReactNode }) {
  // One normalised domain for the bar and for assistive tech: a bad max is 1, the value sits inside it.
  const top = Number.isFinite(max) && max > 0 ? max : 1;
  const now = Number.isFinite(value) ? Math.max(0, Math.min(top, value)) : 0;
  const share = now / top;
  const pct = `${(share * 100).toFixed(2)}%`;
  return (
    <div data-slot="alert-meter" className={cn("mt-[5px] flex flex-wrap items-center gap-x-3 gap-y-1.5", className)} {...props}>
      <span
        role="meter"
        aria-label={label ?? "Usage"}
        aria-valuemin={0}
        aria-valuemax={top}
        aria-valuenow={now}
        className="relative h-1.5 w-40 flex-none"
      >
        <span aria-hidden className="absolute inset-x-0 top-[2.5px] h-px bg-[var(--notchset-rule,var(--border))]" />
        <span
          aria-hidden
          className="absolute start-0 top-[2.5px] h-px bg-foreground transition-[width,background-color] duration-[620ms,300ms] ease-[var(--notchset-ease-unfold),linear] group-data-[tone=warn]/alert:bg-[var(--notchset-signal,var(--destructive))]"
          style={{ width: pct }}
        />
        <span
          aria-hidden
          className="absolute top-0 -ms-[3px] size-1.5 rounded-full bg-foreground transition-[inset-inline-start,background-color] duration-[620ms,300ms] ease-[var(--notchset-ease-unfold),linear] group-data-[tone=warn]/alert:bg-[var(--notchset-signal,var(--destructive))]"
          style={{ insetInlineStart: pct }}
        />
        {threshold !== undefined && (
          <span aria-hidden className="absolute top-0 h-1.5 w-px bg-[var(--notchset-control-edge,var(--input))]" style={{ insetInlineStart: `${Math.max(0, Math.min(1, threshold)) * 100}%` }} />
        )}
      </span>
      {children && <span className="font-mono text-[11px] tracking-[0.04em] whitespace-nowrap text-muted-foreground tabular-nums">{children}</span>}
    </div>
  );
}

/** The action key at the end of the alert: 40px, ink border, mono caps. */
function AlertAction({ className, type = "button", ...props }: React.ComponentProps<"button">) {
  return (
    <button
      data-slot="alert-action"
      type={type}
      className={cn(
        `notchset-focus`,
        "h-10 flex-none cursor-pointer self-center max-sm:ms-[41px] border border-solid border-foreground bg-transparent px-3.5 font-mono text-[12px] font-medium tracking-[0.07em] whitespace-nowrap text-foreground uppercase transition-[background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) hover:bg-accent pointer-coarse:h-11",
        className,
      )}
      {...props}
    />
  );
}

export { Alert, AlertAction, AlertDescription, AlertKicker, AlertMeter, AlertTitle };
