"use client";

/**
 * Theme Switch (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/theme-switch
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { flushSync } from "react-dom";
import { cn } from "@/lib/utils";
import { motionOff, OWN_SOUND, playCue, NOTCHSET_ROOT, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Theme Switch: one key on its plate, [glyph] SWITCH THEME. The sun's rays retract and a
 * mask cuts the core into a crescent (and back), and the page sweeps to the new theme behind a 1px
 * signal line, in the direction of the change (View Transitions; an instant swap without them or
 * under reduced motion).
 *
 * Controlled with `theme` and `onThemeChange` (e.g. next-themes' resolvedTheme / setTheme). On its
 * own it mirrors and toggles the `dark` class on <html> and remembers the choice in localStorage under
 * "theme" (next-themes' key); put <NotchsetThemeScript /> in <head> so the saved choice (else the
 * system preference) is applied before first paint.
 */

export type ThemeName = "light" | "dark";

export type ThemeSwitchProps = Omit<React.ComponentProps<"button">, "children" | "onClick"> & {
  theme?: ThemeName;
  defaultTheme?: ThemeName;
  onThemeChange?: (theme: ThemeName) => void;
  /** The key's label. Default "SWITCH THEME". */
  label?: string;
  /** The localStorage key the choice is saved under; pass the same one to NotchsetThemeScript ("theme"). */
  storageKey?: string;
  /** A 40×40 key; the label moves into aria-label. */
  iconOnly?: boolean;
  /** The page sweep. Default true. */
  sweep?: boolean;
  /** Accessible names. */
  labels?: { toDark?: string; toLight?: string };
};

const STORAGE_KEY = "theme";

function readDocumentTheme(): ThemeName {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function subscribeDocumentTheme(onChange: () => void) {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => mo.disconnect();
}

function applyDocumentTheme(next: ThemeName, storageKey: string) {
  const root = document.documentElement;
  root.classList.toggle("dark", next === "dark");
  root.style.colorScheme = next;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // Private mode or blocked storage: the switch still works for this page.
  }
}

/** The sweep in flight: a newer switch applies instantly instead of racing it. */
let sweeping = 0;
/** Each switch's number: a change runs only if no newer switch came after it (an older sweep's callback can't undo a newer theme). */
let themeGeneration = 0;

/** Runs `change` behind the sweep: View Transitions with a clip from the side of the change. */
function withSweep(next: ThemeName, change: () => void, el: Element | null) {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> } };
  if (!doc.startViewTransition || motionOff(el) || sweeping) return change();
  const root = document.documentElement;
  const token = ++sweeping;
  root.dataset.notchsetSweep = next === "dark" ? "to-dark" : "to-light";
  // The 1px signal line rides the clip edge: its own transition layer, present only in the new state.
  const line = document.createElement("div");
  line.setAttribute("aria-hidden", "true");
  line.dataset.notchsetSweepLine = "";
  const transition = doc.startViewTransition(() => {
    // Commit React's update (a controlled theme) before the new snapshot is taken.
    flushSync(change);
    document.body.appendChild(line);
  });
  transition.ready.catch(() => {});
  transition.finished
    .catch(() => {})
    .finally(() => {
      line.remove();
      if (sweeping === token) {
        sweeping = 0;
        delete root.dataset.notchsetSweep;
      }
    });
}

/**
 * For <head>: applies the saved theme (localStorage "theme"), else the system preference, before
 * first paint, so the page and an uncontrolled ThemeSwitch agree from the start.
 */
function NotchsetThemeScript({ storageKey = STORAGE_KEY }: { storageKey?: string }) {
  // Storage that throws (private mode, blocked) still falls back to the system preference; the key is
  // escaped so it can't close the script element.
  const key = JSON.stringify(storageKey).replace(/</g, "\\u003c");
  const code = `(function(){var t=null;try{t=localStorage.getItem(${key})}catch(e){}try{if(t!=="dark"&&t!=="light")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";var r=document.documentElement;r.classList.toggle("dark",t==="dark");r.style.colorScheme=t}catch(e){}})()`;
  return <script dangerouslySetInnerHTML={{ __html: code }} />;
}

function ThemeSwitch({ theme: themeProp, defaultTheme, onThemeChange, label = "SWITCH THEME", storageKey = STORAGE_KEY, iconOnly = false, sweep = true, labels, className, disabled, ref, "aria-label": ariaLabel, ...props }: ThemeSwitchProps) {
  const [spin, setSpin] = React.useState(0);
  const keyRef = React.useRef<HTMLButtonElement>(null);
  const refs = useComposedRefs<HTMLButtonElement>(ref, keyRef);
  const controlled = themeProp !== undefined;
  // On its own, the page's theme is the one source of truth (defaultTheme is what the server renders).
  const page = React.useSyncExternalStore(subscribeDocumentTheme, readDocumentTheme, () => defaultTheme ?? "light");
  const theme = themeProp ?? page;
  const dark = theme === "dark";

  const toggle = () => {
    const next: ThemeName = dark ? "light" : "dark";
    playCue(keyRef.current, "latch");
    setSpin((s) => s + 1);
    const generation = ++themeGeneration;
    const change = () => {
      if (generation !== themeGeneration) return;
      if (!controlled) applyDocumentTheme(next, storageKey);
      onThemeChange?.(next);
    };
    if (sweep && typeof window !== "undefined") withSweep(next, change, keyRef.current);
    else change();
  };

  const name = dark ? (labels?.toLight ?? "Switch to light theme") : (labels?.toDark ?? "Switch to dark theme");
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4;
    const delay = dark ? i * 22 : 160 + i * 28;
    return {
      x1: 12 + Math.cos(a) * 7.4,
      y1: 12 + Math.sin(a) * 7.4,
      x2: 12 + Math.cos(a) * 10.2,
      y2: 12 + Math.sin(a) * 10.2,
      transition: dark
        ? `transform 260ms var(--notchset-ease-travel) ${delay}ms, opacity 160ms linear ${delay + 80}ms`
        : `transform 380ms cubic-bezier(.34,1.8,.5,1) ${delay}ms, opacity 120ms linear ${delay}ms`,
    };
  });
  const maskId = `notchset-theme-mask-${React.useId().replace(/:/g, "")}`;

  return (
    <span {...NOTCHSET_ROOT} data-slot="theme-switch-plated" className="relative inline-flex [--notchset-plate-color:var(--notchset-control-edge,var(--input))] has-[:hover]:[--notchset-plate-color:var(--foreground)]">
      <span aria-hidden data-slot="plate" className={`notchset-plate`} />
      <button {...OWN_SOUND}
        {...props}
        ref={refs}
        type="button"
        data-slot="theme-switch"
        data-theme={theme}
        // Your aria-label wins; otherwise the visible label is part of the name (for voice control).
        aria-label={ariaLabel ?? (iconOnly ? name : `${label}: ${name}`)}
        disabled={disabled}
        onClick={toggle}
        className={cn(
          `notchset-focus`,
          "flex h-10 pointer-coarse:h-11 cursor-pointer items-center gap-2.5 border border-solid border-[var(--notchset-control-edge,var(--input))] bg-background font-mono text-[12px] font-medium tracking-[0.07em] text-foreground uppercase select-none",
          "transition-[translate,background-color,border-color,color] duration-[var(--notchset-key-up),300ms,300ms,300ms] ease-[var(--notchset-ease-key-up),linear,linear,linear] delay-[0ms,200ms,200ms,200ms]",
          "hover:border-foreground hover:bg-accent active:translate-x-[2px] active:translate-y-[2px] active:duration-[var(--notchset-key-down)] active:ease-linear",
          "disabled:cursor-not-allowed disabled:opacity-40",
          iconOnly ? "w-10 justify-center p-0" : "pe-4 ps-[13px]",
          className,
        )}
      >
        <svg
          aria-hidden
          width="18"
          height="18"
          viewBox="0 0 24 24"
          className="flex-none overflow-visible motion-reduce:!transition-none"
          style={{ transform: `rotate(${dark ? -28 : spin * 90}deg)`, transition: "transform 640ms cubic-bezier(.34,1.4,.5,1)" }}
        >
          <defs>
            <mask id={maskId}>
              <rect x="-4" y="-4" width="32" height="32" fill="white" />
              <circle
                r="5.5"
                fill="black"
                className="motion-reduce:!transition-none"
                style={{
                  cx: dark ? "16.5px" : "23px",
                  cy: dark ? "8px" : "1px",
                  transition: dark ? "cx 520ms var(--notchset-ease-unfold) 160ms, cy 520ms var(--notchset-ease-unfold) 160ms" : "cx 300ms var(--notchset-ease-travel), cy 300ms var(--notchset-ease-travel)",
                }}
              />
            </mask>
          </defs>
          <circle
            cx="12"
            cy="12"
            fill="currentColor"
            mask={`url(#${maskId})`}
            className="motion-reduce:!transition-none"
            style={{ r: dark ? "7.5px" : "4px", transition: dark ? "r 460ms cubic-bezier(.34,1.5,.5,1) 120ms" : "r 420ms cubic-bezier(.34,1.5,.5,1)" }}
          />
          {rays.map((ray, i) => (
            <line
              key={i}
              x1={ray.x1.toFixed(2)}
              y1={ray.y1.toFixed(2)}
              x2={ray.x2.toFixed(2)}
              y2={ray.y2.toFixed(2)}
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="square"
              className="motion-reduce:!transition-none"
              style={{ transform: `scale(${dark ? 0.3 : 1})`, transformOrigin: "12px 12px", opacity: dark ? 0 : 1, transition: ray.transition }}
            />
          ))}
        </svg>
        {!iconOnly && <span>{label}</span>}
      </button>
    </span>
  );
}

export { NotchsetThemeScript, ThemeSwitch };
