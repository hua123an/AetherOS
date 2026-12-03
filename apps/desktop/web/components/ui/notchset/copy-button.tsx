"use client";

/**
 * Copy Button (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/copy-button
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { Check, FlipText, Legend, OWN_SOUND, playCue, NOTCHSET_ROOT, useLatest } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Copy Button: a value in a mono field with a key attached on the right. Copying fills the
 * key with ink and traces a check, the field flips to "COPIED · 12 CHARS" and the footnote to what
 * to do next, the legend's node lights, and everything reverts after 1.7s. Screen readers hear the
 * result through a polite live region.
 */

export type CopyButtonLabels = {
  /** The key's accessible name; `{label}` is the `label` prop. */
  copy: string;
  /** `{n}` is the value's length. */
  copied: string;
  copiedFoot: string;
  failed: string;
};

const DEFAULT_LABELS: CopyButtonLabels = { copy: "Copy {label}", copied: "COPIED · {n} CHARS", copiedFoot: "ON CLIPBOARD", failed: "COULDN'T COPY" };

export type CopyButtonProps = Omit<React.ComponentProps<"div">, "children" | "onCopy"> & {
  value: string;
  /** The legend above the field ("RUN ID"). */
  label?: string;
  /** A shortcut shown in the legend (display only). */
  kbd?: string;
  /** The footnote under the field. */
  footnote?: string;
  /** How long the copied state holds (ms). Default 1700. */
  timeout?: number;
  onCopy?: (value: string) => void;
  labels?: Partial<CopyButtonLabels>;
};

function CopyButton({ value, label = "", kbd, footnote, timeout = 1700, onCopy, labels: labelsProp, className, ...props }: CopyButtonProps) {
  const L = { ...DEFAULT_LABELS, ...labelsProp };
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle");
  // What was actually copied (the value can change while the clipboard write is pending).
  const [copiedText, setCopiedText] = React.useState("");
  const [drawn, setDrawn] = React.useState(false);
  const keyRef = React.useRef<HTMLButtonElement>(null);
  const pending = React.useRef(0);
  const onCopyRef = useLatest(onCopy);

  React.useEffect(() => {
    if (state === "idle") return;
    const d = setTimeout(() => setDrawn(true), 40);
    const t = setTimeout(() => {
      setState("idle");
      setDrawn(false);
    }, timeout);
    return () => {
      clearTimeout(d);
      clearTimeout(t);
    };
  }, [state, timeout]);

  const copy = async () => {
    if (state !== "idle" || pending.current) return;
    const id = ++pending.current;
    const text = value;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    } finally {
      if (pending.current === id) pending.current = 0;
    }
    if (!ok) {
      setState("failed");
      return;
    }
    playCue(keyRef.current, "done");
    setCopiedText(text);
    setState("copied");
    // The caller's callback runs outside the clipboard's failure path: a throw there isn't a failed copy.
    onCopyRef.current?.(text);
  };

  const ok = state === "copied";
  const fieldText = ok ? L.copied.replace("{n}", String(copiedText.length)) : state === "failed" ? L.failed : value;
  const foot = ok ? L.copiedFoot : footnote;

  return (
    <div {...NOTCHSET_ROOT} data-slot="copy-button" data-state={state} className={cn("flex w-72 max-w-full flex-col gap-[9px]", className)} {...props}>
      {(label || kbd) && (
        <Legend label={label} node={ok ? "on" : "off"}>
          {kbd}
        </Legend>
      )}
      <div
        data-slot="copy-button-field"
        className={cn("flex h-10 border border-solid bg-background transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) pointer-coarse:h-11", ok ? "border-foreground" : "border-[var(--notchset-control-edge,var(--input))]")}
      >
        <span
          aria-live="polite"
          className={cn(
            "flex min-w-0 flex-1 items-center overflow-hidden px-3 font-mono whitespace-nowrap",
            ok || state === "failed" ? "text-[11px] font-medium tracking-[0.1em]" : "text-[12px] tracking-[0.02em]",
          )}
        >
          <FlipText>{fieldText}</FlipText>
        </span>
        <button {...OWN_SOUND}
          ref={keyRef}
          type="button"
          data-slot="copy-button-key"
          data-state={state}
          aria-label={L.copy.replace("{label}", label.toLowerCase() || "value").trim()}
          onClick={copy}
          className={cn(
            `notchset-focus`,
            "group/copy -my-px -mr-px flex w-10 flex-none pointer-coarse:w-11 cursor-pointer items-center justify-center border-0 p-0 transition-[background-color,color] duration-(--notchset-fade) ease-(--notchset-ease-fade)",
            ok ? "bg-primary text-primary-foreground" : "bg-transparent text-foreground hover:bg-accent",
          )}
        >
          <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" className="overflow-visible transition-transform duration-[140ms] ease-[cubic-bezier(.2,0,0,1)] group-active/copy:scale-[.86]">
            <path
              d="M4 16 V4 H16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              className="transition-[opacity,translate] duration-[90ms,220ms] ease-[linear,cubic-bezier(.34,1.6,.5,1)] group-hover/copy:-translate-[1.5px]"
              style={{ opacity: ok ? 0 : 1 }}
            />
            <path d="M8 8 H20 V20 H8 Z" fill="none" stroke="currentColor" strokeWidth="1.5" className="transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)" style={{ opacity: ok ? 0 : 1 }} />
          </svg>
          {ok && (
            <span aria-hidden className="absolute">
              <Check drawn={drawn} />
            </span>
          )}
        </button>
      </div>
      {foot && (
        <span className="font-mono text-[11px] tracking-[0.04em] text-muted-foreground">
          <FlipText>{foot}</FlipText>
        </span>
      )}
    </div>
  );
}

export { CopyButton };
