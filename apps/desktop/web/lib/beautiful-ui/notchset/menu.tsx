"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { Dot, FlipText, motionOff, playCue, useLatest } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset menu parts, shared by both builds of Dropdown Menu and Context Menu: the classes,
 * the one highlight block that glides to the active row, the row stagger on open, the leaders that
 * follow the side the popup actually opened on, the identity header, and the hold-to-delete row.
 * The primitives (Base UI Menu, Radix DropdownMenu) do the keyboard, type-ahead, focus and submenus.
 */

/** The popup: an ink frame that unfolds (grid rows) under its leader line, and folds away again. */
export const menuContentClass = cn(
  "group/menu relative z-50 grid min-w-[12rem] grid-rows-[1fr] border border-solid border-foreground bg-background text-foreground outline-none",
  "transition-[grid-template-rows] duration-(--notchset-unfold) ease-(--notchset-ease-unfold) delay-(--notchset-unfold-delay)",
  "data-[starting-style]:grid-rows-[0fr] data-[ending-style]:grid-rows-[0fr] data-[ending-style]:delay-0 data-[ending-style]:duration-200 data-[ending-style]:ease-(--notchset-ease-fold)",
  "motion-safe:data-[state=open]:animate-[notchset-unfold_var(--notchset-unfold)_var(--notchset-ease-unfold)_var(--notchset-unfold-delay)_both] motion-safe:data-[state=closed]:animate-[notchset-fold_var(--notchset-fold)_var(--notchset-ease-fold)_both]",
);
/** A submenu unfolds sideways (grid columns), with its own leader and node on its near edge. */
export const menuSubContentClass = cn(
  "group/menu relative z-50 grid w-[200px] grid-cols-[1fr] border border-solid border-foreground bg-background text-foreground outline-none",
  "transition-[grid-template-columns] duration-[340ms] ease-[var(--notchset-ease-unfold)] delay-[90ms]",
  "data-[starting-style]:grid-cols-[0fr] data-[ending-style]:grid-cols-[0fr] data-[ending-style]:delay-0 data-[ending-style]:duration-200",
  "motion-safe:data-[state=open]:animate-[notchset-unfold-x_var(--notchset-unfold)_var(--notchset-ease-unfold)_var(--notchset-unfold-delay)_both] motion-safe:data-[state=closed]:animate-[notchset-fold-x_var(--notchset-fold)_var(--notchset-ease-fold)_both]",
);

/**
 * The scroller inside a popup: it never outgrows the room the primitive reports. Base UI sets
 * --available-height; each Radix popup sets its own variable, and only that one is defined inside it.
 */
export const menuScrollerClass =
  "relative max-h-[min(36rem,var(--available-height,var(--radix-dropdown-menu-content-available-height,var(--radix-select-content-available-height,var(--radix-context-menu-content-available-height,36rem)))))] overflow-x-hidden overflow-y-auto [scrollbar-width:thin]";

/** Rows: 34px, a 14px slot on the start side (focus dot, check or radio), mono 10px caps. */
export const menuItemClass = cn(
  "group/item relative flex h-[34px] cursor-default items-center gap-2.5 ps-4 pe-[14px] font-mono text-[11px] font-medium tracking-[0.08em] uppercase outline-none select-none",
  "data-[disabled]:cursor-not-allowed data-[disabled]:text-[var(--notchset-faint,var(--muted-foreground))]",
  "data-[variant=destructive]:text-[var(--notchset-signal-text,var(--destructive))]",
  "data-[inset]:ps-10 motion-safe:animate-[notchset-row-in_var(--notchset-row-settle)_var(--notchset-ease-settle)_both] [animation-delay:calc(var(--notchset-row-delay)+var(--row,0)*var(--notchset-row-stagger))]",
  "forced-colors:data-[highlighted]:outline forced-colors:data-[highlighted]:outline-2 forced-colors:data-[highlighted]:-outline-offset-2 forced-colors:data-[highlighted]:outline-[Highlight]",
  "[&_svg]:pointer-events-none [&_svg]:shrink-0",
);

export const menuLabelClass = "flex h-6 items-end ps-4 pe-4 pb-1 font-mono text-[10px] font-normal tracking-[0.1em] text-muted-foreground uppercase data-[inset]:ps-10";
export const menuSeparatorClass = "my-1 h-px bg-[var(--notchset-rule,var(--border))]";
export const menuShortcutClass =
  "ms-auto flex h-[18px] min-w-[18px] items-center justify-center border border-solid border-[var(--notchset-rule,var(--border))] px-1 font-mono text-[10px] font-normal tracking-normal text-muted-foreground transition-[border-color,color] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-data-[highlighted]/item:border-[var(--notchset-control-edge,var(--input))] group-data-[highlighted]/item:text-foreground";

/** The focus dot: a 5px SVG circle that scales in on the highlighted row. */
export function MenuFocusDot() {
  return (
    <span aria-hidden data-slot="dropdown-menu-item-dot" className="flex size-3.5 flex-none items-center justify-center">
      <svg width="5" height="5" viewBox="0 0 5 5" className="!size-[5px] scale-0 transition-transform duration-[220ms] ease-[cubic-bezier(.34,1.3,.5,1)] group-data-[highlighted]/item:scale-100">
        <circle cx="2.5" cy="2.5" r="2.5" fill="currentColor" />
      </svg>
    </span>
  );
}

/** The 11px checkbox square: the check traces in when checked; a dash when indeterminate. */
export function MenuCheck() {
  return (
    <svg aria-hidden width="11" height="11" viewBox="0 0 11 11" className="!size-[11px] flex-none overflow-visible">
      <rect x="1" y="1" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
      <path
        d="M3 5.6 L4.8 7.4 L8.2 3.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="square"
        pathLength={1}
        strokeDasharray={1}
        className="[stroke-dashoffset:1] transition-[stroke-dashoffset] duration-[220ms] ease-[var(--notchset-ease-travel)] group-data-[checked]/item:[stroke-dashoffset:0] group-data-[state=checked]/item:[stroke-dashoffset:0]"
      />
      <path d="M3 5.5 H8" stroke="currentColor" strokeWidth="1.4" className="opacity-0 group-data-[state=indeterminate]/item:opacity-100 group-data-[indeterminate]/item:opacity-100" />
    </svg>
  );
}

/** The 11px radio ring; its dot blooms to r 2 when the row is checked. */
export function MenuRadio() {
  return (
    <svg aria-hidden width="11" height="11" viewBox="0 0 11 11" className="!size-[11px] flex-none overflow-visible">
      <circle cx="5.5" cy="5.5" r="4" fill="none" stroke="currentColor" strokeWidth="1" />
      <circle cx="5.5" cy="5.5" fill="currentColor" className="[r:0px] transition-[r] duration-[320ms] ease-[var(--notchset-ease-bloom)] group-data-[checked]/item:[r:2px] group-data-[state=checked]/item:[r:2px]" />
    </svg>
  );
}

/** A 14px slot that holds the row's mark. */
export function MenuSlot({ children }: { children: React.ReactNode }) {
  return <span className="flex size-3.5 flex-none items-center justify-center">{children}</span>;
}

/** The chevron of a submenu row: it nudges 2px while highlighted, and points the other way in RTL. */
export function MenuChevron() {
  return (
    <svg aria-hidden width="10" height="10" viewBox="0 0 12 12" className="ms-auto !size-2.5 transition-transform duration-[260ms] ease-[cubic-bezier(.34,1.6,.5,1)] group-data-[highlighted]/item:translate-x-[2px] rtl:-scale-x-100 rtl:group-data-[highlighted]/item:-translate-x-[2px]">
      <path d="M4.5 2.5 L8 6 L4.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
    </svg>
  );
}

/**
 * The leader line and the node where it meets the popup, on whichever side the popup actually
 * opened (the primitive's data-side): a menu below draws up to its trigger, above draws down; a
 * submenu draws from its near edge.
 */
export function MenuLeader({ kind = "menu" }: { kind?: "menu" | "sub" }) {
  if (kind === "menu")
    return (
      <>
        <span aria-hidden className="pointer-events-none absolute start-[19.5px] hidden h-[9px] w-px bg-foreground group-data-[side=bottom]/menu:-top-[10px] group-data-[side=bottom]/menu:block group-data-[side=bottom]/menu:origin-bottom group-data-[side=top]/menu:-bottom-[10px] group-data-[side=top]/menu:block group-data-[side=top]/menu:origin-top motion-safe:animate-[notchset-leader-y_120ms_var(--notchset-ease-travel)_both]" />
        <Dot className="start-[16.5px] hidden text-foreground group-data-[side=bottom]/menu:-top-[3.5px] group-data-[side=bottom]/menu:block group-data-[side=top]/menu:-bottom-[3.5px] group-data-[side=top]/menu:block" />
      </>
    );
  return (
    <>
      <span aria-hidden className="pointer-events-none absolute top-4 hidden h-px w-[10px] bg-foreground group-data-[side=left]/menu:-right-[11px] group-data-[side=left]/menu:block group-data-[side=left]/menu:origin-left group-data-[side=right]/menu:-left-[11px] group-data-[side=right]/menu:block group-data-[side=right]/menu:origin-right motion-safe:animate-[notchset-leader-x_110ms_var(--notchset-ease-travel)_both]" />
      <Dot className="top-[13px] hidden text-foreground group-data-[side=left]/menu:-right-[3.5px] group-data-[side=left]/menu:block group-data-[side=right]/menu:-left-[3.5px] group-data-[side=right]/menu:block" />
    </>
  );
}

/**
 * The scroller and its highlight: one 34px field block that glides (170ms) to the highlighted row,
 * signal tint on a destructive row, with a tick as it moves. It also numbers the rows (--row) for the
 * open stagger. Attached when the list itself mounts, so it works on every open.
 */
export function MenuBody({ className, children }: { className?: string; children: React.ReactNode }) {
  const [list, setList] = React.useState<HTMLDivElement | null>(null);
  const block = React.useRef<HTMLSpanElement>(null);
  React.useLayoutEffect(() => {
    const b = block.current;
    if (!list || !b) return;
    let shown: Element | null = null;
    const number = () => list.querySelectorAll<HTMLElement>("[role^=menuitem],[role=option]").forEach((el, i) => el.style.setProperty("--row", String(i)));
    const place = () => {
      const row = list.querySelector<HTMLElement>("[data-highlighted]");
      if (!row) {
        b.style.opacity = "0";
        shown = null;
        return;
      }
      // The same row: only follow it if it moved or resized (no tick); a new row glides with a tick.
      if (row === shown) {
        b.style.top = `${row.offsetTop}px`;
        b.style.height = `${row.offsetHeight}px`;
        return;
      }
      b.style.transition = shown && !motionOff(list) ? "top var(--notchset-travel) var(--notchset-ease-glide), height var(--notchset-travel) var(--notchset-ease-glide), background-color var(--notchset-fade) var(--notchset-ease-fade), opacity var(--notchset-fade) var(--notchset-ease-fade)" : "opacity var(--notchset-fade) var(--notchset-ease-fade)";
      b.style.top = `${row.offsetTop}px`;
      b.style.height = `${row.offsetHeight}px`;
      b.dataset.variant = row.dataset.variant ?? "";
      b.style.opacity = "1";
      if (shown) playCue(row, "tick");
      shown = row;
    };
    number();
    place();
    const mo = new MutationObserver((records) => {
      if (records.some((r) => r.type === "childList")) number();
      place();
    });
    mo.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-highlighted"] });
    // A resize (rows wrapping, a font landing) moves rows without any attribute change.
    const ro = new ResizeObserver(place);
    ro.observe(list);
    return () => {
      mo.disconnect();
      ro.disconnect();
    };
  }, [list]);
  return (
    <div ref={setList} className={cn(menuScrollerClass, className)}>
      <span
        ref={block}
        aria-hidden
        data-slot="dropdown-menu-highlight"
        className="pointer-events-none absolute inset-x-0 top-0 h-[34px] bg-[var(--notchset-faceplate,var(--accent))] opacity-0 data-[variant=destructive]:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_14%,var(--background)))]"
      />
      {children}
    </div>
  );
}

/** The identity header: a 13px node, a title in Archivo and a mono meta line, ruled underneath. */
export function MenuHeader({ title, meta, className, ...props }: Omit<React.ComponentProps<"div">, "title"> & { title: React.ReactNode; meta?: React.ReactNode }) {
  return (
    <div data-slot="dropdown-menu-header" className={cn("flex h-[58px] items-center gap-3 border-b border-solid border-[var(--notchset-rule,var(--border))] px-4", className)} {...props}>
      <svg aria-hidden width="13" height="13" viewBox="0 0 13 13" className="flex-none overflow-visible">
        <circle cx="6.5" cy="6.5" r="4" fill="var(--background)" stroke="currentColor" strokeWidth="1" />
        <circle cx="6.5" cy="6.5" r="2" fill="currentColor" />
      </svg>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-sans text-sm leading-[1.1] font-medium">{title}</span>
        {meta && <span className="font-mono text-[11px] tracking-[0.02em] whitespace-nowrap text-muted-foreground uppercase">{meta}</span>}
      </div>
    </div>
  );
}

export type HoldLabels = { holding: string; done: string };

export type HoldHandlers = {
  onPointerDown?: React.PointerEventHandler<HTMLElement>;
  onPointerUp?: React.PointerEventHandler<HTMLElement>;
  onPointerCancel?: React.PointerEventHandler<HTMLElement>;
  onLostPointerCapture?: React.PointerEventHandler<HTMLElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
  onKeyUp?: React.KeyboardEventHandler<HTMLElement>;
  onBlur?: React.FocusEventHandler<HTMLElement>;
};

/**
 * The hold-to-delete row's logic: press and hold (pointer, Enter or Space) for `holdMs` and a 2px
 * signal bar fills the row; release, blur, losing the pointer, disabling or unmounting cancels.
 * Each hold is one operation and confirms with the latest callback. Your handlers run first.
 */
export function useMenuHold({ holdMs, onConfirm, disabled, theirs }: { holdMs: number; onConfirm?: () => void; disabled?: boolean; theirs: HoldHandlers }) {
  const [progress, setProgress] = React.useState(0);
  const [phase, setPhase] = React.useState<"idle" | "hold" | "done">("idle");
  const raf = React.useRef(0);
  const op = React.useRef(0);
  const latest = useLatest(onConfirm);
  const cancel = React.useCallback(() => {
    op.current++;
    cancelAnimationFrame(raf.current);
    setPhase((p) => (p === "hold" ? "idle" : p));
    setProgress((p) => (p < 1 ? 0 : p));
  }, []);
  React.useEffect(() => cancel, [disabled, holdMs, cancel]);
  const start = (el: HTMLElement) => {
    if (phase !== "idle" || disabled) return;
    const id = ++op.current;
    playCue(el, "signal");
    const t0 = performance.now();
    setPhase("hold");
    const loop = (now: number) => {
      if (op.current !== id) return;
      const p = Math.min(1, (now - t0) / holdMs);
      setProgress(p);
      if (p < 1) {
        raf.current = requestAnimationFrame(loop);
        return;
      }
      playCue(el, "confirm");
      setPhase("done");
      latest.current?.();
    };
    raf.current = requestAnimationFrame(loop);
  };
  const handlers: Required<HoldHandlers> = {
    onPointerDown: (e) => {
      theirs.onPointerDown?.(e);
      if (e.defaultPrevented || e.button !== 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      start(e.currentTarget);
    },
    onPointerUp: (e) => {
      theirs.onPointerUp?.(e);
      cancel();
    },
    onPointerCancel: (e) => {
      theirs.onPointerCancel?.(e);
      cancel();
    },
    onLostPointerCapture: (e) => {
      theirs.onLostPointerCapture?.(e);
      cancel();
    },
    onKeyDown: (e) => {
      theirs.onKeyDown?.(e);
      if (e.defaultPrevented) return;
      if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
        e.preventDefault();
        start(e.currentTarget);
      }
    },
    onKeyUp: (e) => {
      theirs.onKeyUp?.(e);
      if (e.key === "Enter" || e.key === " ") cancel();
    },
    onBlur: (e) => {
      theirs.onBlur?.(e);
      cancel();
    },
  };
  return { phase, progress, handlers };
}

/** The hold row's inside: the focus dot, the flipping label and the fill bar. */
export function MenuHoldFace({ phase, progress, children, labels, shortcut }: { phase: "idle" | "hold" | "done"; progress: number; children: string; labels: HoldLabels; shortcut?: React.ReactNode }) {
  return (
    <>
      <MenuFocusDot />
      <FlipText className="min-w-0 flex-1 overflow-hidden">{phase === "hold" ? labels.holding : phase === "done" ? labels.done : children}</FlipText>
      {shortcut}
      {/* The same hold as Button's and Confirm Button's: a signal fill behind the row and a red meter along its bottom. */}
      <span aria-hidden className="pointer-events-none absolute inset-y-0 start-0 -z-10 bg-[color-mix(in_oklab,var(--notchset-signal,var(--destructive))_26%,var(--background))]" style={{ width: `${(progress * 100).toFixed(1)}%` }} />
      <span aria-hidden className="absolute start-0 bottom-0 h-[3px] bg-[var(--notchset-signal,var(--destructive))]" style={{ width: `${(progress * 100).toFixed(1)}%` }} />
    </>
  );
}
