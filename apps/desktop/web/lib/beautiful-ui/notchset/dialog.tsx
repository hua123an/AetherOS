"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { Node } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Dialog, shared by both builds: the classes for the scrim and the panel
 * (it unrolls from the top with clip-path and settles 8px; it rolls back up on close), the header
 * kicker, the comparison table and the context that lets DialogConfirm close the dialog when its
 * action has finished.
 */

export const dialogOverlayClass =
  "fixed inset-0 z-50 bg-[var(--notchset-scrim,rgba(17,17,16,.42))] transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade) data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[ending-style]:duration-200 motion-safe:data-[state=open]:animate-[notchset-fade-in_260ms_linear] motion-safe:data-[state=closed]:animate-[notchset-fade-out_200ms_linear]";

export const dialogContentClass = cn(
  "fixed top-1/2 left-1/2 z-50 flex w-[392px] max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col border border-solid border-foreground bg-background text-foreground outline-none",
  "[clip-path:inset(0)] transition-[clip-path,translate] duration-[420ms,520ms] ease-[var(--notchset-ease-unfold),cubic-bezier(.34,1.4,.5,1)] delay-[60ms,0ms]",
  "data-[starting-style]:[clip-path:inset(0_0_100%_0)] data-[starting-style]:translate-y-[calc(-50%-8px)]",
  "data-[ending-style]:[clip-path:inset(0_0_100%_0)] data-[ending-style]:delay-0 data-[ending-style]:duration-200 data-[ending-style]:ease-(--notchset-ease-fold)",
  "motion-safe:data-[state=open]:animate-[notchset-unroll_420ms_var(--notchset-ease-unfold)_60ms_both] motion-safe:data-[state=closed]:animate-[notchset-rollup_200ms_var(--notchset-ease-travel)_both]",
  "max-sm:w-[calc(100%-2rem)]",
);

export const dialogCloseClass = cn(
  `notchset-focus`,
  "absolute end-3 top-3 flex size-8 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-foreground transition-colors duration-(--notchset-fade) ease-(--notchset-ease-fade) hover:bg-accent pointer-coarse:size-11",
);

export function CloseGlyph() {
  return (
    <svg aria-hidden width="12" height="12" viewBox="0 0 12 12">
      <path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export const dialogHeaderClass = "flex flex-col gap-1.5 border-b border-solid border-[var(--notchset-rule,var(--border))] ps-5 pe-14 pt-5 pb-4 text-start";
export const dialogFooterClass = "flex flex-col-reverse gap-2.5 px-5 pt-1 pb-5 sm:flex-row sm:justify-end [&>*]:max-sm:w-full";
export const dialogTitleClass = "m-0 font-sans text-lg leading-tight font-medium";
export const dialogDescriptionClass = "m-0 px-5 pt-4 font-sans text-sm leading-[1.5] text-muted-foreground";

/** The small mono line above the title ("PLANNER-V14 · STAGING → PROD"). */
export function DialogKicker({ className, ...props }: React.ComponentProps<"p">) {
  return <p data-slot="dialog-kicker" className={cn("m-0 font-mono text-[10px] tracking-[0.14em] text-muted-foreground uppercase", className)} {...props} />;
}

export type CompareRow = { metric: React.ReactNode; before: React.ReactNode; after: React.ReactNode; delta?: React.ReactNode };

/**
 * The comparison table: a header row (the population, then the before and after columns marked
 * with a hollow and a filled node, then the change), 32px rows, the new values settling in.
 */
export function DialogCompare({
  rows,
  population,
  beforeLabel,
  afterLabel,
  changeLabel = "CHANGE",
  className,
  ...props
}: Omit<React.ComponentProps<"table">, "children"> & { rows: readonly CompareRow[]; population: React.ReactNode; beforeLabel: React.ReactNode; afterLabel: React.ReactNode; changeLabel?: React.ReactNode }) {
  const cell = "h-8 px-2 text-start font-mono text-[11px] tracking-[0.04em] whitespace-nowrap tabular-nums first:ps-0 last:pe-0 last:text-end";
  return (
    <div className="mx-5 mt-4 overflow-x-auto">
      <table data-slot="dialog-compare" className={cn("w-full border-collapse border-t border-solid border-foreground", className)} {...props}>
        <thead>
          <tr className="border-b border-solid border-[var(--notchset-rule,var(--border))]">
            <th scope="col" className={cn(cell, "font-normal text-muted-foreground")}>
              {population}
            </th>
            <th scope="col" className={cn(cell, "font-normal text-muted-foreground")}>
              <span className="inline-flex items-center gap-1.5">
                <Node state="off" />
                {beforeLabel}
              </span>
            </th>
            <th scope="col" className={cn(cell, "font-normal text-foreground")}>
              <span className="inline-flex items-center gap-1.5">
                <Node state="on" />
                {afterLabel}
              </span>
            </th>
            <th scope="col" className={cn(cell, "font-normal text-muted-foreground")}>
              {changeLabel}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-solid border-[var(--notchset-rule,var(--border))] last:border-b-0">
              <th scope="row" className={cn(cell, "font-medium text-foreground")}>
                {r.metric}
              </th>
              <td className={cn(cell, "text-muted-foreground")}>{r.before}</td>
              <td className={cn(cell, "text-foreground motion-safe:animate-[notchset-settle_380ms_var(--notchset-ease-settle)_both]")} style={{ animationDelay: `${480 + i * 90}ms` }}>
                {r.after}
              </td>
              <td className={cn(cell, "text-[var(--notchset-signal-text,var(--destructive))] motion-safe:animate-[notchset-settle_380ms_var(--notchset-ease-settle)_both]")} style={{ animationDelay: `${520 + i * 90}ms` }}>
                {r.delta}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Lets DialogConfirm close its dialog when its action is done. `session` counts the dialog's opens and
 * closes, so a close scheduled in one session never closes the next.
 */
export const DialogCloseContext = React.createContext<{ close: () => void; session: React.RefObject<number> } | null>(null);

/** The session counter for a Dialog root: it moves on every open or close, controlled ones included. */
export function useDialogSession(open: boolean | undefined) {
  const session = React.useRef(0);
  React.useEffect(() => {
    session.current += 1;
  }, [open]);
  return session;
}

/**
 * DialogConfirm's close: after its action settles, close the dialog `delay` ms later, but only if it is
 * still the session the action started in. A newer confirmation replaces the pending close; unmounting
 * cancels it.
 */
export function useConfirmClose(delay: number) {
  const ctx = React.useContext(DialogCloseContext);
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  return (done: Promise<unknown>) => {
    if (!ctx) return;
    const started = ctx.session.current;
    clearTimeout(timer.current);
    done.then(
      () => {
        if (ctx.session.current !== started) return;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          if (ctx.session.current === started) ctx.close();
        }, delay);
      },
      () => {},
    );
  };
}
