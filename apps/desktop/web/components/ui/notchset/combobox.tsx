"use client";

/**
 * Combobox (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/combobox
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, playCue } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Combobox (no primitive, one file for both builds). A 40px field whose leading
 * slot shows the chosen person's avatar (a magnifier otherwise). Focus selects the text so typing
 * replaces it. Typing completes inline (aria-autocomplete="both"): when a label starts with what you
 * typed, the rest is filled in and selected, so the next key overwrites it; deleting never completes.
 * The list shows five 44px rows and scrolls: avatar with presence, the label with the match underlined,
 * the role, a five-dot load meter (signal when full) and a 2px bar on the chosen row. Tab or Enter
 * accepts; blur or Esc reverts to the committed value.
 */

export type ComboboxItem = {
  value: string;
  label: string;
  initials?: string;
  meta?: string;
  presence?: "online" | "away" | "offline";
  /** 0–5: open work, drawn as dots; at the maximum they turn signal. */
  load?: number;
};

const ROW = 44;

function Combobox({
  items,
  value,
  onValueChange,
  label,
  meta,
  placeholder = "Type a name",
  help,
  maxLoad = 5,
  labels,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
}: {
  items: readonly ComboboxItem[];
  value: string | null;
  onValueChange: (value: string | null) => void;
  label?: React.ReactNode;
  meta?: React.ReactNode;
  placeholder?: string;
  /** The line under the field, from the chosen item (null when none). */
  help?: (item: ComboboxItem | null, draft: string) => { text: React.ReactNode; tone?: "muted" | "ink" | "signal" };
  maxLoad?: number;
  labels?: { none?: (q: string) => string; clear?: string; show?: string; footer?: readonly string[]; loadOpen?: (n: number) => string; loadFree?: string };
  className?: string;
  /** The field's name when there is no visible label. */
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  const uid = React.useId();
  const input = React.useRef<HTMLInputElement>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const chosen = items.find((i) => i.value === value) ?? null;
  const [draft, setDraft] = React.useState(chosen?.label ?? "");
  const [typed, setTyped] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [focus, setFocus] = React.useState(false);
  const [h, setH] = React.useState(0);
  const sel = React.useRef<[number, number] | null>(null);
  React.useLayoutEffect(() => {
    if (sel.current && input.current) {
      input.current.setSelectionRange(sel.current[0], sel.current[1]);
      sel.current = null;
    }
  });
  // Follow the committed value, and its label, when either changes from outside.
  const committed = `${value ?? ""}\u0000${chosen?.label ?? ""}`;
  const [seen, setSeen] = React.useState(committed);
  if (seen !== committed) {
    setSeen(committed);
    setDraft(chosen?.label ?? "");
  }

  const ty = typed.trim().toLowerCase();
  const shown = items.filter((i) => !ty || i.label.toLowerCase().includes(ty));
  const hi = Math.min(h, Math.max(0, shown.length - 1));
  const matched = !!chosen && draft === chosen.label;

  const revert = () => {
    setOpen(false);
    setTyped("");
    setDraft(chosen?.label ?? "");
  };
  const pick = (it: ComboboxItem) => {
    playCue(input.current, "tick");
    setDraft(it.label);
    setTyped("");
    setOpen(false);
    onValueChange(it.value);
  };
  const scrollTo = (n: number) => {
    const L = list.current;
    if (!L) return;
    const top = 4 + n * ROW;
    if (top < L.scrollTop) L.scrollTop = top - 4;
    else if (top + ROW > L.scrollTop + L.clientHeight) L.scrollTop = top + ROW + 4 - L.clientHeight;
  };
  const L = { none: (q: string) => `NO ONE MATCHES “${q.toUpperCase()}”`, clear: "Clear", show: "Show options", footer: ["↵ ASSIGN", "TAB COMPLETES", "ESC"], loadOpen: (n: number) => `${n} OPEN`, loadFree: "FREE", ...labels };
  const h2 = help?.(matched ? chosen : null, draft);

  return (
    <div {...NOTCHSET_ROOT} data-slot="combobox-root" className={cn("flex flex-col gap-2", className)}>
      {(label || meta) && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <label htmlFor={uid} className="font-mono text-[11px] font-medium tracking-[0.1em] whitespace-nowrap text-foreground">
            {label}
          </label>
          {meta && <span className="font-mono text-[10px] tracking-[0.06em] whitespace-nowrap text-muted-foreground">{meta}</span>}
        </div>
      )}
      <div className="relative">
        <div
          data-slot="combobox"
          className={cn("flex h-10 items-center border border-solid bg-background transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) pointer-coarse:h-11", open || focus ? "border-foreground" : "border-[var(--notchset-control-edge,var(--input))]")}
        >
          <span className="flex w-10 flex-none items-center justify-center">
            {matched && chosen?.initials ? (
              <span className="flex size-[22px] items-center justify-center rounded-full bg-foreground font-mono text-[10px] font-medium tracking-[0.02em] text-background">{chosen.initials}</span>
            ) : (
              <svg aria-hidden width="13" height="13" viewBox="0 0 13 13" className="text-muted-foreground">
                <circle cx="5.5" cy="5.5" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <path d="M8.6 8.6 L12 12" stroke="currentColor" strokeWidth="1.2" />
              </svg>
            )}
          </span>
          <input
            ref={input}
            id={uid}
            role="combobox"
            aria-label={label ? undefined : ariaLabel}
            aria-labelledby={label ? undefined : ariaLabelledby}
            aria-expanded={open}
            aria-controls={`${uid}-list`}
            aria-activedescendant={open && shown[hi] ? `${uid}-o-${shown[hi].value}` : undefined}
            aria-autocomplete="both"
            value={draft}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            onFocus={(e) => {
              e.currentTarget.select();
              setFocus(true);
              setOpen(true);
              setH(Math.max(0, shown.findIndex((x) => x.value === value)));
            }}
            onBlur={() => {
              setFocus(false);
              revert();
            }}
            onChange={(e) => {
              const v = e.target.value;
              // No completion while an IME is composing: the text isn't final yet.
              const native = e.nativeEvent as InputEvent;
              const insert = !native.isComposing && /^insert/.test(native.inputType ?? "");
              let next = v;
              let n = 0;
              if (insert && v) {
                const lv = v.toLowerCase();
                const m = items.find((i) => i.label.toLowerCase().startsWith(lv));
                if (m) {
                  next = m.label;
                  sel.current = [v.length, next.length];
                  const filtered = items.filter((i) => i.label.toLowerCase().includes(lv.trim()));
                  n = Math.max(0, filtered.findIndex((x) => x.value === m.value));
                }
              }
              setTyped(v);
              setDraft(next);
              setOpen(true);
              setH(n);
              if (list.current) list.current.scrollTop = 0;
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (!open) {
                  setOpen(true);
                  return;
                }
                if (!shown.length) return;
                const n = (hi + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
                setH(n);
                scrollTo(n);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (open && shown[hi]) pick(shown[hi]);
              } else if (e.key === "Tab" && open) {
                const exact = items.find((i) => i.label === draft) ?? shown[hi];
                if (exact && draft) pick(exact);
              } else if (e.key === "Escape") {
                e.preventDefault();
                revert();
              }
            }}
            className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13.5px] font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground"
          />
          {draft && (
            <button
              {...OWN_SOUND}
              type="button"
              tabIndex={-1}
              aria-label={L.clear}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setDraft("");
                setTyped("");
                setOpen(true);
                setH(0);
                onValueChange(null);
                input.current?.focus();
              }}
              className="flex size-7 flex-none cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
            >
              <svg aria-hidden width="10" height="10" viewBox="0 0 10 10">
                <path d="M1.5 1.5 L8.5 8.5 M8.5 1.5 L1.5 8.5" stroke="currentColor" strokeWidth="1.2" />
              </svg>
            </button>
          )}
          <button
            {...OWN_SOUND}
            type="button"
            tabIndex={-1}
            aria-label={L.show}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (open) {
                revert();
                return;
              }
              // Focusing an input that already has focus fires no focus event, so open it here too.
              input.current?.focus();
              setOpen(true);
              setH(Math.max(0, shown.findIndex((x) => x.value === value)));
            }}
            className="flex h-[38px] w-[34px] flex-none cursor-pointer items-center justify-center border-0 border-s border-solid border-[var(--notchset-rule,var(--border))] bg-transparent p-0 text-foreground pointer-coarse:h-[42px] pointer-coarse:w-11"
          >
            <svg aria-hidden width="9" height="9" viewBox="0 0 12 12" className={cn("transition-transform duration-300 ease-[cubic-bezier(.34,1.5,.5,1)]", open && "rotate-180")}>
              <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
            </svg>
          </button>
        </div>
        <span aria-hidden className={cn("absolute start-5 top-10 h-2 w-px origin-top bg-foreground transition-transform", open ? "scale-y-100 duration-100 ease-[var(--notchset-ease-travel)]" : "scale-y-0 delay-100 duration-[80ms] ease-linear")} />
        <div
          id={`${uid}-list`}
          role="listbox"
          aria-label={typeof label === "string" ? label : (ariaLabel ?? "Options")}
          className={cn(
            "absolute inset-x-0 top-12 z-40 grid border border-solid border-foreground bg-background transition-[grid-template-rows,visibility]",
            open ? "visible grid-rows-[1fr] delay-[80ms] duration-[360ms] ease-[var(--notchset-ease-unfold)]" : "invisible grid-rows-[0fr] duration-[160ms] ease-[var(--notchset-ease-travel)]",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div ref={list} className="max-h-[228px] overflow-y-auto [scrollbar-color:var(--notchset-control-edge,var(--input))_transparent] [scrollbar-width:thin]">
              <div className="relative py-1">
                <span aria-hidden className="absolute inset-x-0 h-11 bg-[var(--notchset-faceplate,var(--card))] transition-[top,opacity] duration-[var(--notchset-travel),var(--notchset-fade)] ease-[var(--notchset-ease-glide),var(--notchset-ease-fade)]" style={{ top: 4 + hi * ROW, opacity: shown.length ? 1 : 0 }} />
                {shown.map((it, j) => {
                  const on = it.value === value;
                  const q = typed.trim();
                  const k = q ? it.label.toLowerCase().indexOf(q.toLowerCase()) : -1;
                  const load = it.load ?? 0;
                  const full = load >= maxLoad;
                  return (
                    <div
                      key={it.value}
                      id={`${uid}-o-${it.value}`}
                      role="option"
                      aria-selected={on}
                      // Mouse-down keeps focus in the input; the click (primary button, or an assistive click) picks.
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(it)}
                      onMouseEnter={() => setH(j)}
                      className="relative flex h-11 cursor-pointer items-center gap-[11px] px-3 text-foreground motion-safe:animate-[notchset-fade-in_160ms_linear_both,notchset-lift-down_340ms_cubic-bezier(.34,1.5,.5,1)_both]"
                      style={{ animationDelay: `${140 + Math.min(j, 6) * 35}ms` }}
                    >
                      <span aria-hidden className={cn("absolute start-0 top-2.5 bottom-2.5 w-0.5 bg-foreground transition-transform duration-[260ms] ease-[cubic-bezier(.34,1.3,.5,1)]", on ? "scale-y-100" : "scale-y-0")} />
                      {it.initials && (
                        <span className={cn("relative flex size-[26px] flex-none items-center justify-center rounded-full border border-solid border-foreground font-mono text-[10px] font-medium", on ? "bg-foreground text-background" : "bg-background text-foreground")}>
                          {it.initials}
                          {it.presence && it.presence !== "offline" && (
                            <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className="absolute -end-[3px] -bottom-[3px]">
                              <circle cx="5" cy="5" r="4.2" className="fill-background" />
                              <circle cx="5" cy="5" r="2.6" strokeWidth="1" className={cn("stroke-foreground", it.presence === "online" ? "fill-foreground" : "fill-background")} />
                            </svg>
                          )}
                        </span>
                      )}
                      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
                        <span className="truncate font-sans text-[13px] font-medium">
                          {k < 0 ? (
                            it.label
                          ) : (
                            <>
                              {it.label.slice(0, k)}
                              <span className="font-bold underline decoration-1 underline-offset-[3px]">{it.label.slice(k, k + q.length)}</span>
                              {it.label.slice(k + q.length)}
                            </>
                          )}
                        </span>
                        {it.meta && <span className="font-mono text-[10px] tracking-[0.05em] whitespace-nowrap text-muted-foreground uppercase">{it.meta}</span>}
                      </span>
                      {it.load !== undefined && (
                        <span className="flex flex-none items-center gap-[7px]">
                          <svg aria-hidden width="34" height="6" viewBox="0 0 34 6" className="overflow-visible">
                            {Array.from({ length: maxLoad }, (_, d) => (
                              <circle
                                key={d}
                                cx={3 + d * 7}
                                cy="3"
                                r="2.3"
                                strokeWidth="1"
                                className={d < load ? (full ? "fill-[var(--notchset-signal,var(--destructive))] stroke-[var(--notchset-signal,var(--destructive))]" : "fill-foreground stroke-foreground") : "fill-background stroke-[var(--notchset-control-edge,var(--input))]"}
                              />
                            ))}
                          </svg>
                          <span className={cn("w-[42px] text-end font-mono text-[10px] tracking-[0.04em] whitespace-nowrap", full ? "text-[var(--notchset-signal-text,var(--destructive))]" : "text-muted-foreground")}>
                            {load ? L.loadOpen(load) : L.loadFree}
                          </span>
                        </span>
                      )}
                    </div>
                  );
                })}
                {!shown.length && <div className="flex h-11 items-center px-3.5 font-mono text-[11px] tracking-[0.04em] text-muted-foreground">{L.none(typed.trim())}</div>}
              </div>
            </div>
            <div className="flex h-7 items-center gap-3.5 border-t border-solid border-[var(--notchset-rule,var(--border))] px-3.5 font-mono text-[10px] tracking-[0.1em] whitespace-nowrap text-muted-foreground">
              {L.footer.map((f) => (
                <span key={f}>{f}</span>
              ))}
            </div>
          </div>
        </div>
      </div>
      {h2 && (
        <span
          aria-live="polite"
          className={cn(
            "font-mono text-[11px] tracking-[0.04em] [text-wrap:pretty]",
            h2.tone === "signal" ? "text-[var(--notchset-signal-text,var(--destructive))]" : h2.tone === "ink" ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {h2.text}
        </span>
      )}
    </div>
  );
}

export { Combobox };
