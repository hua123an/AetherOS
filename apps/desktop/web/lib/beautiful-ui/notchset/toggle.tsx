"use client";

import * as React from "react";
import { cva } from "class-variance-authority";
import { FlipText, Node, NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Toggle (the latch), shared by both builds: a key on its plate that stays down while it is
 * on. Two lines inside, the name and a sub-label that flips between ON and its description, and a
 * node above that lights. Position reports the state as well as colour. With plain children (an
 * icon, one word) it is shadcn's Toggle in Notchset: square, flat, ink when pressed.
 */

const toggleVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-none border border-solid font-mono font-medium tracking-[0.08em] uppercase select-none disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "border-transparent bg-transparent text-foreground hover:bg-accent data-[pressed]:bg-primary data-[pressed]:text-primary-foreground data-[state=on]:bg-primary data-[state=on]:text-primary-foreground",
        outline: "border-[var(--notchset-control-edge,var(--input))] bg-background text-foreground hover:border-foreground data-[pressed]:border-foreground data-[pressed]:bg-accent data-[state=on]:border-foreground data-[state=on]:bg-accent",
        latch:
          "relative h-10 w-24 flex-col !items-start !justify-center !gap-[5px] border-[var(--notchset-control-edge,var(--input))] bg-background px-2.5 text-left text-foreground transition-[translate,background-color,border-color] duration-[var(--notchset-key-up),120ms,120ms] ease-[var(--notchset-ease-key-up),linear,linear] hover:border-foreground active:translate-x-[2px] active:translate-y-[2px] active:duration-[var(--notchset-key-down)] active:ease-linear data-[pressed]:translate-x-[2px] data-[pressed]:translate-y-[2px] data-[pressed]:border-foreground data-[pressed]:bg-accent data-[state=on]:translate-x-[2px] data-[state=on]:translate-y-[2px] data-[state=on]:border-foreground data-[state=on]:bg-accent pointer-coarse:h-11",
      },
      size: {
        default: "h-8 min-w-8 px-2 text-[12px]",
        sm: "h-7 min-w-7 px-1.5 text-[11px]",
        lg: "h-10 min-w-10 px-2.5 text-[12px]",
      },
    },
    compoundVariants: [{ variant: "latch", class: "h-10 w-24 px-2.5" }],
    defaultVariants: { variant: "default", size: "default" },
  },
);

/** The latch's inside: the name, and a sub-label that flips between ON and the description. */
function LatchFace({ on, children, description, onLabel = "ON" }: { on: boolean; children: React.ReactNode; description?: string; onLabel?: string }) {
  return (
    <>
      <span data-slot="toggle-label" className="text-[11px] leading-none font-medium tracking-[0.08em]">
        {children}
      </span>
      {description !== undefined && (
        <span data-slot="toggle-description" className={on ? "text-[10px] leading-none font-normal tracking-[0.1em] text-foreground" : "text-[10px] leading-none font-normal tracking-[0.1em] text-muted-foreground"}>
          <FlipText>{on ? onLabel : description}</FlipText>
        </span>
      )}
    </>
  );
}

/** A latch with its plate behind it and its node above. */
function LatchFrame({ on, node = true, children }: { on: boolean; node?: boolean; children: React.ReactNode }) {
  return (
    <span {...NOTCHSET_ROOT} data-slot="toggle-latch" className="inline-flex flex-col items-center gap-2.5">
      {node && <Node state={on ? "on" : "off"} delay={on ? 60 : 0} />}
      <span className="relative inline-flex [--notchset-plate-color:var(--notchset-control-edge,var(--input))] has-[[aria-pressed=true]]:[--notchset-plate-color:var(--foreground)] has-[:hover]:[--notchset-plate-color:var(--foreground)]">
        <span aria-hidden data-slot="plate" className={`notchset-plate`} />
        {children}
      </span>
    </span>
  );
}

/**
 * The key's real pressed state, read from the primitive's aria-pressed, so the latch's node and
 * sub-label always agree with it (controlled, uncontrolled or driven by a toggle group). Pass the
 * returned callback as a ref; the server renders `initial`.
 */
function usePressedState(initial: boolean) {
  const [el, setEl] = React.useState<HTMLElement | null>(null);
  const subscribe = React.useCallback(
    (onChange: () => void) => {
      if (!el) return () => {};
      const mo = new MutationObserver(onChange);
      mo.observe(el, { attributes: true, attributeFilter: ["aria-pressed"] });
      return () => mo.disconnect();
    },
    [el],
  );
  const pressed = React.useSyncExternalStore(
    subscribe,
    () => (el ? el.getAttribute("aria-pressed") === "true" : initial),
    () => initial,
  );
  return [pressed, setEl] as const;
}

/** The class Notchset adds to every key, kept out of the cva string so the build can split it. */
const TOGGLE_FOCUS = `notchset-focus`;

export { LatchFace, LatchFrame, TOGGLE_FOCUS, toggleVariants, usePressedState };
