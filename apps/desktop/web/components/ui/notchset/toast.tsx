"use client";

/**
 * Toast (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/toast
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, playCue, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Toast (no primitive, one file for both builds). A `toast()` call, like
 * sonner's, and a <Toaster /> to place once. Toasts stack without overlapping: newest at the bottom,
 * 64px each on a 72px pitch, at most three visible, older ones sliding up (420ms) as the region grows
 * (360ms). Each has an 11px node, a title, a mono meta line, an optional action (Undo replaces the
 * toast with its inverse) and a dismiss key, and a 2px countdown line along its bottom edge. Hovering
 * or focusing the stack pauses every countdown. Alt+T moves focus to the stack; Esc dismisses a toast.
 */

export type ToastTone = "default" | "warn";
export type ToastContent = { title: string; meta?: string; tone?: ToastTone };
export type ToastOptions = Omit<ToastContent, "title"> & {
  /** One action key; `then` is the toast that replaces this one after it runs (an Undo's inverse). */
  action?: { label: string; onClick?: () => void; then?: ToastContent };
  /** Milliseconds before it clears (5000). */
  duration?: number;
  id?: number;
};
// gen: one per push. A toast re-sent under the same id is a new generation: it restarts its
// lifetime, and a removal scheduled for the old one never takes the new one with it.
type ToastRecord = ToastContent & ToastOptions & { id: number; gen: number; out: boolean };

// ---------------------------------------------------------------------------------------------
// The store: one list for the page; every Toaster reads it.
// ---------------------------------------------------------------------------------------------

let records: ToastRecord[] = [];
let seq = 0;
let gens = 0;
const listeners = new Set<() => void>();
const EMPTY: ToastRecord[] = [];
const emit = () => listeners.forEach((l) => l());
const set = (next: ToastRecord[]) => {
  records = next;
  emit();
};

function push(input: ToastContent & ToastOptions) {
  // Automatic ids skip any id a caller has used, so the two never collide.
  let id = input.id;
  if (id === undefined) {
    do id = ++seq;
    while (records.some((t) => t.id === id));
  }
  // Keep a few beyond the visible three so older ones can slide out of sight, not vanish.
  set([...records.filter((t) => !t.out && t.id !== id), { ...input, id, gen: ++gens, out: false }].slice(-5));
  return id;
}

function dismiss(id?: number) {
  const going = records.filter((t) => !t.out && (id === undefined || t.id === id)).map((t) => t.gen);
  if (!going.length) return;
  set(records.map((t) => (going.includes(t.gen) ? { ...t, out: true } : t)));
  // The exit runs 260ms, then those generations leave the list (a replacement sent meanwhile stays).
  setTimeout(() => set(records.filter((t) => !going.includes(t.gen))), 260);
}

/** Show a toast. `toast("Planner v14 is live", { meta, tone, action, duration })`, or one object. */
function toast(title: string | (ToastContent & ToastOptions), options: ToastOptions = {}) {
  return push(typeof title === "string" ? { ...options, title } : title);
}
toast.dismiss = dismiss;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The toasts on screen now (not leaving), oldest first: for a count or a status line. */
function useToasts() {
  const list = React.useSyncExternalStore(
    subscribe,
    () => records,
    () => EMPTY,
  );
  return React.useMemo(() => list.filter((t) => !t.out), [list]);
}

// ---------------------------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------------------------

const PITCH = 72;
const HEIGHT = 64;

function Toaster({
  max: maxProp = 3,
  duration = 5000,
  label = "Notifications",
  dismissLabel = "Dismiss",
  hotkey = "t",
  className,
  ref,
  onPointerEnter,
  onPointerLeave,
  onFocus,
  onBlur,
  ...props
}: Omit<React.ComponentProps<"section">, "children"> & {
  /** Visible at once (3, at most 5: the store keeps five). */
  max?: number;
  /** Default life of a toast in ms (5000). */
  duration?: number;
  label?: string;
  dismissLabel?: string;
  /** Alt + this key focuses the stack ("t"); empty to turn it off. */
  hotkey?: string;
}) {
  const list = React.useSyncExternalStore(
    subscribe,
    () => records,
    () => EMPTY,
  );
  const max = Number.isFinite(maxProp) ? Math.min(5, Math.max(1, Math.trunc(maxProp))) : 3;
  const region = React.useRef<HTMLElement>(null);
  const refs = useComposedRefs<HTMLElement>(ref, region);
  // Hover and focus pause separately: leaving with the pointer while a toast holds focus keeps it paused.
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const paused = hovered || focused;
  const live = list.filter((t) => !t.out);
  const n = Math.min(live.length, max);
  // Where focus was before Alt+T: it goes back there when the last focused toast leaves.
  const origin = React.useRef<HTMLElement | null>(null);
  const passFocus = React.useCallback(() => {
    const next = [...(region.current?.querySelectorAll<HTMLElement>("[data-slot=toast]:not([aria-hidden]):not([inert]) button") ?? [])].at(-1);
    (next ?? (origin.current?.isConnected ? origin.current : null))?.focus();
  }, []);

  // A new toast sounds once: a rise, or the signal for a warning.
  const lastSounded = React.useRef(0);
  React.useEffect(() => {
    const newest = live[live.length - 1];
    if (!newest || newest.id <= lastSounded.current) return;
    lastSounded.current = newest.id;
    playCue(region.current, newest.tone === "warn" ? "signal" : "tap");
  }, [live]);

  React.useEffect(() => {
    if (!hotkey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.code === `Key${hotkey.toUpperCase()}`) {
        e.preventDefault();
        // The newest toast still on show (not hidden past the visible limit, not leaving).
        const live = [...(region.current?.querySelectorAll<HTMLElement>("[data-slot=toast]:not([aria-hidden]):not([inert])") ?? [])];
        const target = live.at(-1)?.querySelector<HTMLElement>("button");
        if (!target) return;
        if (!region.current?.contains(document.activeElement)) origin.current = document.activeElement as HTMLElement | null;
        target.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkey]);

  return (
    <section
      {...props}
      {...NOTCHSET_ROOT}
      ref={refs}
      aria-label={hotkey ? `${label} (Alt+${hotkey.toUpperCase()})` : label}
      data-slot="toaster"
      className={cn(
        "pointer-events-none fixed end-6 bottom-6 z-[100] w-[340px] max-w-[calc(100vw-32px)] transition-[height] duration-[360ms] ease-[var(--notchset-ease-unfold)]",
        className,
      )}
      style={{ height: n ? HEIGHT + (n - 1) * PITCH : 0 }}
      onPointerEnter={(e) => {
        onPointerEnter?.(e);
        setHovered(true);
      }}
      onPointerLeave={(e) => {
        onPointerLeave?.(e);
        setHovered(false);
      }}
      onFocus={(e) => {
        onFocus?.(e);
        setFocused(true);
      }}
      onBlur={(e) => {
        onBlur?.(e);
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <ol className="m-0 list-none p-0">
        {list.map((t) => {
          const i = t.out ? -1 : live.length - 1 - live.findIndex((x) => x.id === t.id);
          return <ToastItem key={t.id} toast={t} index={i} hidden={i >= max} paused={paused} duration={t.duration ?? duration} dismissLabel={dismissLabel} onLeave={passFocus} />;
        })}
      </ol>
    </section>
  );
}

function ToastItem({ toast: t, index, hidden, paused, duration, dismissLabel, onLeave }: { toast: ToastRecord; index: number; hidden: boolean; paused: boolean; duration: number; dismissLabel: string; onLeave: () => void }) {
  const item = React.useRef<HTMLLIElement>(null);
  // Leaving (or hidden past the limit) while it holds focus: focus moves on before the toast goes inert.
  React.useLayoutEffect(() => {
    if ((t.out || hidden) && item.current?.contains(document.activeElement)) onLeave();
  }, [t.out, hidden, onLeave]);
  const warn = t.tone === "warn";
  // Where it sat when it began to leave: it fades out in place.
  const [lastIndex, setLastIndex] = React.useState(index);
  if (index >= 0 && index !== lastIndex) setLastIndex(index);
  const y = -(index >= 0 ? index : lastIndex) * PITCH;

  // The countdown: runs while not paused; a resume always leaves at least 1.2s.
  const [life, setLife] = React.useState({ remaining: duration, run: 0 });
  const started = React.useRef(0);
  const lifeRef = React.useRef(life);
  React.useEffect(() => {
    lifeRef.current = life;
  });
  // A new generation (the same id sent again with new content) starts a full life.
  const gen = React.useRef(t.gen);
  React.useEffect(() => {
    if (gen.current === t.gen) return;
    gen.current = t.gen;
    lifeRef.current = { remaining: duration, run: lifeRef.current.run + 1 };
    setLife(lifeRef.current);
  }, [t.gen, duration]);
  React.useEffect(() => {
    if (t.out) return;
    if (paused) return;
    started.current = performance.now();
    const timer = setTimeout(() => dismiss(t.id), lifeRef.current.remaining);
    return () => {
      clearTimeout(timer);
      const left = lifeRef.current.remaining - (performance.now() - started.current);
      // Paused (or reset): bank what's left, at least 1.2s, for the next run of the line.
      setLife((l) => ({ remaining: Math.max(1200, left), run: l.run + 1 }));
    };
  }, [paused, t.out, t.id, t.gen]);

  const act = () => {
    t.action?.onClick?.();
    dismiss(t.id);
    const then = t.action?.then;
    if (then) setTimeout(() => push({ ...then }), 120);
  };

  return (
    <li
      {...OWN_SOUND}
      ref={item}
      data-slot="toast"
      data-tone={warn ? "warn" : "default"}
      role={warn ? "alert" : "status"}
      aria-hidden={hidden || undefined}
      inert={hidden || t.out || undefined}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape") dismiss(t.id);
      }}
      className={cn(
        "pointer-events-auto absolute inset-x-0 bottom-0 h-16 transition-[translate,opacity] duration-[420ms,200ms] ease-[cubic-bezier(.34,1.3,.5,1),linear] outline-none",
        hidden && "opacity-0",
      )}
      style={{ translate: `0 ${y}px`, zIndex: 10 - Math.max(0, index) }}
    >
      <div
        className={cn(
          "relative flex h-full items-center gap-3 border border-solid bg-background ps-3.5 pe-2 text-foreground",
          warn ? "border-[var(--notchset-signal-text,var(--destructive))]" : "border-foreground",
          t.out
            ? "motion-safe:animate-[notchset-toast-out_260ms_var(--notchset-ease-travel)_both]"
            : "motion-safe:animate-[notchset-fade-in_200ms_linear_both,notchset-toast-in_420ms_cubic-bezier(.34,1.3,.5,1)_both]",
        )}
      >
        <svg aria-hidden width="11" height="11" viewBox="0 0 11 11" className={cn("flex-none overflow-visible", warn ? "text-[var(--notchset-signal,var(--destructive))]" : "text-foreground")}>
          <circle cx="5.5" cy="5.5" r="4" fill="none" stroke="currentColor" strokeWidth="1" />
          <circle cx="5.5" cy="5.5" r="2.2" fill="currentColor" />
        </svg>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span data-slot="toast-title" className="truncate font-sans text-[13.5px] leading-[1.2] font-medium">
            {t.title}
          </span>
          {t.meta && (
            <span data-slot="toast-meta" className="truncate font-mono text-[10px] tracking-[0.06em] text-muted-foreground">
              {t.meta}
            </span>
          )}
        </div>
        {t.action && (
          <button
            type="button"
            onClick={act}
            className={cn(
              `notchset-focus`,
              "h-7 flex-none cursor-pointer border border-solid border-foreground bg-transparent px-[9px] font-mono text-[11px] font-medium tracking-[0.08em] text-foreground uppercase transition-[background-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) hover:bg-accent",
            )}
          >
            {t.action.label}
          </button>
        )}
        <button
          type="button"
          aria-label={dismissLabel}
          onClick={() => dismiss(t.id)}
          className={cn(
            `notchset-focus`,
            "[--notchset-focus-inset:-3px] flex size-7 flex-none cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted-foreground transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade) hover:text-foreground pointer-coarse:size-11",
          )}
        >
          <svg aria-hidden width="9" height="9" viewBox="0 0 10 10">
            <path d="M1.5 1.5 L8.5 8.5 M8.5 1.5 L1.5 8.5" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
        {!t.out && (
          <span
            key={life.run}
            aria-hidden
            className={cn(
              `notchset-life`,
              "absolute start-0 -bottom-px h-0.5 w-full origin-left animate-[notchset-life_var(--notchset-life-ms)_linear_both] rtl:origin-right",
              warn ? "bg-[var(--notchset-signal,var(--destructive))]" : "bg-foreground",
            )}
            style={
              {
                "--notchset-life-ms": `${life.remaining}ms`,
                "--notchset-life-from": Math.min(1, life.remaining / duration),
                animationPlayState: paused ? "paused" : "running",
              } as React.CSSProperties
            }
          />
        )}
      </div>
    </li>
  );
}

export { Toaster, toast, useToasts };
