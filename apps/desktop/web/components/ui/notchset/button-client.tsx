"use client";

/**
 * Button (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/button
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/lib/beautiful-ui/notchset/button-variants";
import { NOTCHSET_ROOT, kbdToShortcut, playCue, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";
import { ButtonContent, ButtonPlate, chain, iconSize, useButtonModes, useButtonPhase, type ButtonExtras, type ButtonSize, type ButtonVariant } from "@/lib/beautiful-ui/notchset/button";

/*
 * Notchset Button (Radix build). shadcn's Button, same exports, variants, sizes and data-slot, in
 * Notchset: square, mono caps, a tick ruler on hover, the scanner while it works, a traced check when
 * done, and the Plate variant that presses onto its plate. Return a Promise from onClick and it
 * runs loading → done → idle by itself. Use asChild for links, as in shadcn's Radix build.
 */

type ButtonProps = Omit<React.ComponentProps<"button">, "onClick"> &
  ButtonExtras & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    asChild?: boolean;
    onClick?: (event: React.MouseEvent<HTMLButtonElement>) => unknown;
  };

/**
 * Slot runs the child's own onClick before the button's, so while it works the child's handler is
 * wrapped too: a press then reaches neither (no second run, no navigation, no submit).
 */
function guardChild(children: React.ReactNode, busy: boolean) {
  if (!busy || !React.isValidElement<{ onClick?: (e: React.MouseEvent) => void }>(children)) return children;
  return React.cloneElement(children, {
    onClick: (e: React.MouseEvent) => {
      e.preventDefault();
    },
  });
}

function ButtonClient({ className, variant = "default", size = "default", asChild = false, icon, iconPosition, kbd, loading, success, loadingLabel, successLabel, successHold, flat, pressed, count, progress, disabledReason, confirm, hold, holdingLabel, onHoldComplete, undoMs, onUndo, onClick, onPointerDown, onPointerUp, onPointerCancel, onLostPointerCapture, onKeyDown, onKeyUp, onBlur, children, ref, ...props }: ButtonProps) {
  const own = React.useRef<HTMLButtonElement>(null);
  const refs = useComposedRefs<HTMLButtonElement>(ref, own);
  const [phase, run] = useButtonPhase({ loading, success, successHold });
  const busy = phase === "loading";
  const modes = useButtonModes({ confirm, hold, onHoldComplete, undoMs, onUndo, disabledReason, disabled: Boolean(props.disabled) });
  const reasonId = React.useId();
  const Comp = asChild ? Slot.Root : "button";
  const button = (
    <Comp
      {...NOTCHSET_ROOT}
      ref={refs}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      data-state={phase}
      data-mode={modes.mode === "idle" ? undefined : modes.mode}
      aria-busy={busy || undefined}
      aria-pressed={pressed}
      aria-disabled={disabledReason ? true : undefined}
      aria-describedby={disabledReason ? reasonId : undefined}
      onPointerDown={chain(onPointerDown, modes.handlers.onPointerDown)}
      onPointerUp={chain(onPointerUp, modes.handlers.onPointerUp)}
      onPointerCancel={chain(onPointerCancel, modes.handlers.onPointerCancel)}
      onLostPointerCapture={chain(onLostPointerCapture, modes.handlers.onLostPointerCapture)}
      onKeyDown={chain(onKeyDown, modes.handlers.onKeyDown)}
      onKeyUp={chain(onKeyUp, modes.handlers.onKeyUp)}
      onBlur={chain(onBlur, modes.handlers.onBlur)}
      aria-keyshortcuts={kbdToShortcut(kbd)}
      onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
        // While it works, a press does nothing: no second run and no form submit.
        if (busy) {
          e.preventDefault();
          return;
        }
        // Arming, undo and a disabled reason take the press; the action runs on the second press or the hold.
        if (modes.consume(e)) return;
        playCue(own.current, variant === "destructive" ? "signal" : variant === "plate" ? "latch" : variant === "ghost" || variant === "link" ? "tick" : "tap");
        run(own.current, onClick?.(e));
      }}
      className={cn(`notchset-focus`, buttonVariants({ variant, size }), className)}
      {...props}
    >
      {asChild ? (
        guardChild(children, busy)
      ) : (
        <ButtonContent phase={phase} icon={icon} iconPosition={iconPosition} kbd={kbd} loadingLabel={loadingLabel} successLabel={successLabel} ruler={!flat && variant !== "link"} iconOnly={iconSize(size)} mode={modes.mode} confirm={confirm} hold={hold} holdingLabel={holdingLabel} holdProgress={modes.holdProgress} undoLeft={modes.undoLeft} undoMs={undoMs} count={count} progress={progress} disabledReason={disabledReason} reasonId={reasonId}>
          {children}
        </ButtonContent>
      )}
    </Comp>
  );
  // Plate keys and hold keys rest on a plate (a hold sinks the key onto it).
  return (variant === "plate" || hold) && !flat ? <ButtonPlate>{button}</ButtonPlate> : button;
}

export { ButtonClient };
export type { ButtonProps };
