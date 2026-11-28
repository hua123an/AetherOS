"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { buttonVariants, type ButtonSize } from "@/lib/beautiful-ui/notchset/button-variants";
import { Check, RollingNumber, Scanner, playCue, useLatest } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Button, shared by both builds (the base Button). shadcn's Button in Notchset:
 * square, mono caps, flat at rest, a tick ruler along the bottom on hover, a five-tick scanner while
 * it works and a check that traces in when it's done. The Plate variant rests on a 1px plate offset
 * 2px and presses onto it. The width never moves: the idle, loading and done labels share one grid
 * cell, so the widest sets it (no measuring).
 */

export type ButtonPhase = "idle" | "loading" | "success";

/** Line glyphs on a 24 grid, 1.5 stroke, square caps. */
export const BUTTON_ICONS = {
  play: "M7 4 V20 L19 12 Z",
  arrow: "M4 12 H19 M13 6 L19 12 L13 18",
  plus: "M12 4 V20 M4 12 H20",
  trace: "M4 18 H10 V6 H20",
  stop: "M6 6 H18 V18 H6 Z",
  copy: "M8 8 H20 V20 H8 Z M4 16 V4 H16",
  external: "M14 4 H20 V10 M20 4 L11 13 M17 14 V20 H4 V7 H10",
} as const;
export type ButtonIconName = keyof typeof BUTTON_ICONS;

export type { ButtonSize, ButtonVariant } from "@/lib/beautiful-ui/notchset/button-variants";

/** What Notchset adds to shadcn's Button props. All optional. */
export type ButtonExtras = {
  /** A Notchset glyph, or your own icon (an svg). shadcn-style icon children work too. */
  icon?: ButtonIconName | React.ReactNode;
  iconPosition?: "left" | "right";
  /** A shortcut hint in a box (e.g. "⌘↵"); display only. */
  kbd?: string;
  /** Controlled working state: the scanner and loadingLabel; clicks are ignored. */
  loading?: boolean;
  /** Controlled done state: the check and successLabel. */
  success?: boolean;
  loadingLabel?: string;
  successLabel?: string;
  /** How long an automatic success shows before idle (ms). Default 1400. */
  successHold?: number;
  /** No hover ruler and, on Plate, no plate. */
  flat?: boolean;
  /** A toggle: stays filled with ink while true (aria-pressed). */
  pressed?: boolean;
  /** A number after the label that rolls when it changes (a like count). */
  count?: number;
  /** 0–1: a fill grows inside the key and a rolling percentage follows the label (an upload). */
  progress?: number;
  /** Disabled with a reason: still focusable, says why in a tag above it, and ignores presses. */
  disabledReason?: string;
  /** Two steps: the first press arms it (this label, signal fill), the second runs onClick. Disarms after 3s or on Esc. */
  confirm?: string;
  /** Press and hold for this long (ms) to run onHoldComplete: the key sinks onto its plate while a fill grows. */
  hold?: number;
  holdingLabel?: string;
  onHoldComplete?: () => void;
  /** After a hold completes, the key offers Undo for this long (ms; default 5000, 0 for none). */
  undoMs?: number;
  onUndo?: () => void;
};

export type ButtonMode = "idle" | "armed" | "hold" | "undo";

const ARM_MS = 3000;

/**
 * The modes beyond a plain press: armed (confirm), hold and undo. Returns the mode, the hold's progress
 * and the undo seconds left, handlers to merge onto the button, and `consume(e)`, which the click handler
 * calls first: true means the press was the mode's (arm, undo, a reason) and onClick must not run.
 */
export function useButtonModes({ confirm, hold, onHoldComplete, undoMs = 5000, onUndo, disabledReason, disabled }: Pick<ButtonExtras, "confirm" | "hold" | "onHoldComplete" | "undoMs" | "onUndo" | "disabledReason"> & { disabled?: boolean }) {
  const [mode, setMode] = React.useState<ButtonMode>("idle");
  const [holdProgress, setHoldProgress] = React.useState(0);
  const [undoLeft, setUndoLeft] = React.useState(0);
  const op = React.useRef(0);
  const latest = useLatest({ onHoldComplete, onUndo });
  const holdMs = hold && Number.isFinite(hold) && hold > 0 ? hold : 0;
  const undoWindow = Number.isFinite(undoMs) && undoMs > 0 ? undoMs : 0;

  // Armed disarms by itself.
  React.useEffect(() => {
    if (mode !== "armed") return;
    const t = setTimeout(() => setMode("idle"), ARM_MS);
    return () => clearTimeout(t);
  }, [mode]);

  // Undo counts down whole seconds toward an absolute deadline; at zero the action is final.
  React.useEffect(() => {
    if (mode !== "undo") return;
    const deadline = performance.now() + undoWindow;
    const iv = setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
      setUndoLeft(left);
      if (left <= 0) {
        clearInterval(iv);
        setMode("idle");
      }
    }, 200);
    return () => clearInterval(iv);
  }, [mode, undoWindow]);

  const cancelHold = () => {
    if (mode !== "hold") return;
    op.current++;
    setMode("idle");
    setHoldProgress(0);
  };
  const startHold = (el: HTMLElement) => {
    if (!holdMs || mode !== "idle" || disabled || disabledReason) return;
    const id = ++op.current;
    playCue(el, "signal");
    setMode("hold");
    const t0 = performance.now();
    // A timeout loop, not only requestAnimationFrame, so a hold still completes in a background tab.
    const step = () => {
      if (op.current !== id) return;
      const p = Math.min(1, (performance.now() - t0) / holdMs);
      setHoldProgress(p);
      if (p < 1) {
        setTimeout(step, 16);
        return;
      }
      playCue(el, "confirm");
      latest.current.onHoldComplete?.();
      setHoldProgress(0);
      if (undoWindow) {
        setUndoLeft(Math.ceil(undoWindow / 1000));
        setMode("undo");
      } else setMode("idle");
    };
    setTimeout(step, 16);
  };

  const consume = (e: React.MouseEvent<HTMLElement>) => {
    if (disabledReason) {
      e.preventDefault();
      playCue(e.currentTarget, "signal");
      return true;
    }
    if (mode === "undo") {
      playCue(e.currentTarget, "tick");
      setMode("idle");
      latest.current.onUndo?.();
      return true;
    }
    // A hold button runs on the hold, never on a click.
    if (holdMs) return true;
    if (confirm && mode !== "armed") {
      playCue(e.currentTarget, "signal");
      setMode("armed");
      return true;
    }
    if (mode === "armed") setMode("idle");
    return false;
  };

  const handlers = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (!holdMs || e.button !== 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      startHold(e.currentTarget);
    },
    onPointerUp: cancelHold,
    onPointerCancel: cancelHold,
    onLostPointerCapture: cancelHold,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === "Escape" && (mode === "armed" || mode === "hold")) {
        e.preventDefault();
        if (mode === "armed") setMode("idle");
        else cancelHold();
        return;
      }
      if (holdMs && (e.key === " " || e.key === "Enter") && !e.repeat && mode === "idle") {
        e.preventDefault();
        startHold(e.currentTarget);
      }
    },
    onKeyUp: (e: React.KeyboardEvent<HTMLElement>) => {
      if (holdMs && (e.key === " " || e.key === "Enter")) cancelHold();
    },
    onBlur: () => {
      cancelHold();
      setMode((m) => (m === "armed" ? "idle" : m));
    },
  };
  return { mode, holdProgress, undoLeft, consume, handlers };
}

/** Merges two handlers: yours first, then the button's unless you prevented the default. */
export function chain<E extends React.SyntheticEvent>(yours: ((e: E) => void) | undefined, ours: (e: E) => void) {
  return (e: E) => {
    yours?.(e);
    if (!e.defaultPrevented) ours(e);
  };
}

/** Runs an async click: loading while the Promise is pending, then success for successHold, then idle. */
export function useButtonPhase({ loading, success, successHold = 1400 }: Pick<ButtonExtras, "loading" | "success" | "successHold">) {
  const [own, setOwn] = React.useState<ButtonPhase>("idle");
  React.useEffect(() => {
    if (own !== "success") return;
    const t = setTimeout(() => setOwn("idle"), successHold);
    return () => clearTimeout(t);
  }, [own, successHold]);
  const phase: ButtonPhase = loading ? "loading" : success ? "success" : own;
  const run = (el: HTMLElement | null, result: unknown) => {
    if (!result || typeof (result as Promise<unknown>).then !== "function" || loading !== undefined) return;
    setOwn("loading");
    (result as Promise<unknown>).then(
      () => {
        playCue(el, "done");
        setOwn("success");
      },
      () => setOwn("idle"),
    );
  };
  return [phase, run] as const;
}

function Glyph({ icon }: { icon: ButtonExtras["icon"] }) {
  if (typeof icon === "string" && icon in BUTTON_ICONS) {
    return (
      <svg aria-hidden viewBox="0 0 24 24">
        <path d={BUTTON_ICONS[icon as ButtonIconName]} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="square" strokeLinejoin="miter" />
      </svg>
    );
  }
  return <>{icon as React.ReactNode}</>;
}

/**
 * The inside: the icon slot (icon, scanner or check), the labels stacked in one grid cell (the
 * widest sets the width; only the current one is visible and read), the kbd box, and the ruler.
 */
function ButtonContent({
  phase,
  icon,
  iconPosition = "left",
  kbd,
  loadingLabel,
  successLabel,
  children,
  ruler,
  iconOnly,
  mode = "idle",
  confirm,
  holdingLabel = "KEEP HOLDING",
  hold,
  holdProgress = 0,
  undoLeft = 0,
  undoMs,
  count,
  progress,
  disabledReason,
  reasonId,
}: ButtonExtras & { phase: ButtonPhase; children?: React.ReactNode; ruler: boolean; iconOnly: boolean; mode?: ButtonMode; holdProgress?: number; undoLeft?: number; reasonId?: string }) {
  const undoSeconds = Math.ceil((undoMs ?? 5000) / 1000);
  const hasStates = loadingLabel !== undefined || successLabel !== undefined || confirm !== undefined || Boolean(hold);
  const working = typeof progress === "number" && progress >= 0 && progress < 1;
  const iconSlot =
    phase === "loading" ? (
      <Scanner height={12} />
    ) : phase === "success" ? (
      <Check />
    ) : icon !== undefined ? (
      <Glyph icon={icon} />
    ) : null;
  const label = (text: React.ReactNode, on: boolean) => (
    <span data-slot="button-label" aria-hidden={!on || undefined} className={cn("col-start-1 row-start-1 transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)", on ? "opacity-100" : "invisible opacity-0")}>
      {text}
    </span>
  );
  const shown = mode === "armed" ? "armed" : mode === "hold" ? "hold" : mode === "undo" ? "undo" : phase;
  return (
    <>
      {iconPosition === "left" && iconSlot && (
        <span data-slot="button-icon" className="flex size-(--b-ic) items-center justify-center">
          {iconSlot}
        </span>
      )}
      {!iconOnly &&
        (hasStates ? (
          <span className="grid">
            {label(children, shown === "idle")}
            {label(loadingLabel ?? children, shown === "loading")}
            {label(successLabel ?? children, shown === "success")}
            {confirm !== undefined && label(confirm, shown === "armed")}
            {hold ? label(holdingLabel, shown === "hold") : null}
            {/* The undo label is laid out at its widest (the full window) so the width never moves. */}
            {hold && (undoMs ?? 5000) > 0 ? label(`UNDO · ${shown === "undo" ? undoLeft : undoSeconds}S`, shown === "undo") : null}
          </span>
        ) : (
          children
        ))}
      {iconPosition === "right" && iconSlot && (
        <span data-slot="button-icon" className="flex size-(--b-ic) items-center justify-center">
          {iconSlot}
        </span>
      )}
      {iconOnly && phase === "idle" && !iconSlot && children}
      {count !== undefined && <RollingNumber value={count} height={14} className="font-medium" />}
      {working && <RollingNumber value={`${Math.round(progress * 100)}%`} height={14} className="font-normal opacity-80" />}
      {kbd && !iconOnly && phase !== "success" && (
        <span
          aria-hidden
          data-slot="button-kbd"
          className="flex h-(--b-kh) items-center border border-solid border-(--b-kbd,color-mix(in_oklab,currentColor_32%,transparent)) px-[5px] text-(length:--b-kfs) font-normal tracking-[0.02em] tabular-nums pointer-coarse:hidden"
        >
          {kbd}
        </span>
      )}
      {/* The hold or progress fill behind the content, and its meter along the bottom edge: it reads as a
          loader on every key (red on signal keys). */}
      {(mode === "hold" || working) && (
        <>
          <span aria-hidden data-slot="button-fill" className="pointer-events-none absolute inset-y-0 start-0 -z-10 bg-(--notchset-button-fill,color-mix(in_oklab,currentColor_26%,transparent))" style={{ width: `${((mode === "hold" ? holdProgress : (progress ?? 0)) * 100).toFixed(2)}%` }} />
          <span aria-hidden data-slot="button-meter" className="pointer-events-none absolute start-0 bottom-0 h-[3px] bg-(--notchset-button-meter,currentColor)" style={{ width: `${((mode === "hold" ? holdProgress : (progress ?? 0)) * 100).toFixed(2)}%` }} />
        </>
      )}
      {disabledReason && (
        <span
          id={reasonId}
          role="tooltip"
          data-slot="button-reason"
          className="pointer-events-none absolute bottom-[calc(100%+10px)] left-1/2 z-20 flex h-7 -translate-x-1/2 translate-y-1 items-center bg-primary px-2.5 font-mono text-[11px] font-medium tracking-[0.06em] whitespace-nowrap text-primary-foreground uppercase opacity-0 transition-[opacity,translate] duration-[160ms] group-hover/button:translate-y-0 group-hover/button:opacity-100 group-focus-visible/button:translate-y-0 group-focus-visible/button:opacity-100"
        >
          {disabledReason}
        </span>
      )}
      {ruler && (
        <span
          aria-hidden
          data-slot="button-ruler"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-1 opacity-0 transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade) [background-image:repeating-linear-gradient(90deg,var(--b-tick,color-mix(in_oklab,currentColor_30%,transparent))_0_1px,transparent_1px_4px)] group-hover/button:opacity-100 group-aria-busy/button:!opacity-0 pointer-coarse:hidden"
        />
      )}
    </>
  );
}

/** The plate under a Plate button: a 1px frame offset 2px that the key presses onto. */
function ButtonPlate({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      data-slot="button-plated"
      className={cn(
        "relative inline-flex [--notchset-plate-color:var(--notchset-control-edge,var(--input))] has-[:hover,:focus-visible,[aria-busy=true]]:[--notchset-plate-color:var(--foreground)] has-[:disabled,[aria-disabled=true]]:[--notchset-plate-color:var(--notchset-rule,var(--border))] has-[[data-variant=signal][data-mode=hold],[data-variant=signal][data-mode=undo]]:[--notchset-plate-color:var(--notchset-signal-text,var(--destructive))]",
        className,
      )}
    >
      <span aria-hidden data-slot="plate" className={`notchset-plate`} />
      {children}
    </span>
  );
}

const iconSize = (size: ButtonSize) => typeof size === "string" && size.startsWith("icon");

export { ButtonContent, ButtonPlate, buttonVariants, iconSize };
