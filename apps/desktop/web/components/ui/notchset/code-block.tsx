"use client";

/**
 * Code Block (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/code-block
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, motionOff, playCue, copyText } from "@/lib/beautiful-ui/notchset/instrument";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";
import { SegmentedControl } from "@/components/ui/notchset/segmented-control";

/*
 * Notchset Code Block (no primitive, one file for both builds). Monochrome syntax: tokens
 * differ by weight and shade, not colour (keywords ink 600, calls ink 500, strings muted, comments and
 * punctuation edge). Line numbers are buttons: click marks a line, shift-click a range; marked lines
 * take the field ground. Several files switch with a segmented control: the body lifts away (100ms)
 * and settles in (340ms). Copy flashes every line, which fades back one after another.
 */

const TRACE = "cubic-bezier(.7,0,.25,1)";
const SETTLE = "cubic-bezier(.34,1.3,.5,1)";

const KEYWORDS: Record<string, readonly string[]> = {
  ts: ["import", "from", "export", "const", "let", "var", "await", "async", "new", "return", "function", "if", "else", "type", "interface"],
  js: ["import", "from", "export", "const", "let", "var", "await", "async", "new", "return", "function", "if", "else"],
  py: ["from", "import", "as", "await", "async", "def", "return", "if", "else", "class", "with", "for", "in"],
  sh: ["curl", "export", "npx", "pnpm", "npm"],
};
type Kind = "keyword" | "call" | "string" | "number" | "comment" | "punct" | "plain";
const TONE: Record<Kind, string> = {
  keyword: "text-foreground font-semibold",
  call: "text-foreground font-medium",
  string: "text-muted-foreground",
  number: "text-foreground",
  comment: "text-muted-foreground",
  punct: "text-muted-foreground",
  plain: "text-foreground",
};

/** A small tokenizer for the monochrome palette. Swap in Shiki or Prism and map scopes to the same kinds. */
export function tokenize(line: string, lang: string): { t: string; k: Kind }[] {
  const re = /(\/\/.*$|#.*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b\d[\d_.]*\b|[A-Za-z_$][\w$]*|\s+|.)/g;
  const kw = KEYWORDS[lang] ?? [];
  const out: { t: string; k: Kind }[] = [];
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const t = m[0];
    let k: Kind = "punct";
    if (/^(\/\/|#)/.test(t) && !(lang === "sh" && t.startsWith("#!"))) k = "comment";
    else if (/^["']/.test(t)) k = "string";
    else if (/^\d/.test(t)) k = "number";
    else if (/^[A-Za-z_$]/.test(t)) k = kw.includes(t) ? "keyword" : line[m.index + t.length] === "(" ? "call" : "plain";
    else if (/^\s+$/.test(t)) k = "plain";
    out.push({ t, k });
  }
  return out;
}

/** "3" or "3-7" as line numbers, kept to the file's own lines (so "1-999999999" costs nothing). */
const parseRange = (r: string | undefined, count: number) => {
  const m = /^(\d+)(?:-(\d+))?$/.exec(r ?? "");
  if (!m) return [];
  const a = Math.max(1, Math.min(+m[1]!, +(m[2] ?? m[1]!)));
  const b = Math.min(count, Math.max(+m[1]!, +(m[2] ?? m[1]!)));
  return b < a ? [] : Array.from({ length: b - a + 1 }, (_, i) => a + i);
};
const lineCount = (f: CodeFile | undefined) => (f ? f.code.replace(/\n$/, "").split("\n").length : 0);
const focusOf = (f: CodeFile | undefined) => {
  const lines = parseRange(f?.highlight, lineCount(f));
  return { lines, anchor: lines[0] ?? null };
};

export type CodeFile = { lang: string; label: string; filename: string; code: string; highlight?: string };

function CodeBlock({
  files,
  defaultLang,
  onCopy,
  wrap = false,
  className,
}: {
  files: readonly CodeFile[];
  /** The file shown first (by lang). */
  defaultLang?: string;
  onCopy?: (code: string) => void;
  /** Wrap long lines instead of scrolling. */
  wrap?: boolean;
  className?: string;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  const start = Math.max(0, files.findIndex((f) => f.lang === defaultLang));
  const [view, setView] = React.useState({ i: start, ph: "idle" as "idle" | "out" | "pre", shown: start });
  const [focus, setFocus] = React.useState<{ lines: number[]; anchor: number | null }>(() => focusOf(files[start]));
  const [copied, setCopied] = React.useState(false);
  const [flash, setFlash] = React.useState(false);
  const timers = React.useRef<ReturnType<typeof setTimeout>[]>([]);
  React.useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (f: () => void, ms: number) => timers.current.push(setTimeout(f, ms));

  // A file list that shrinks (or arrives empty) never leaves the view on a missing file.
  const current = Math.min(view.i, files.length - 1);
  const file = files[view.shown] ?? files[current];
  if (!file) return null;
  const lines = file.code.replace(/\n$/, "").split("\n");
  const fs = new Set(focus.lines);
  const sorted = [...fs].sort((a, b) => a - b);
  const contig = sorted.length > 0 && sorted.at(-1)! - sorted[0]! + 1 === sorted.length;
  const range = !fs.size ? "CLICK A LINE NUMBER" : contig ? (sorted.length === 1 ? `L${sorted[0]}` : `L${sorted[0]}–L${sorted.at(-1)}`) : `${sorted.length} LINES`;

  const switchTo = (i: number) => {
    if (i === view.i || !files[i]) return;
    const foc = focusOf(files[i]);
    // A newer switch replaces any that is still fading.
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (motionOff(root.current)) {
      setView({ i, ph: "idle", shown: i });
      setFocus(foc);
      return;
    }
    setView((v) => ({ ...v, i, ph: "out" }));
    later(() => {
      setView({ i, ph: "pre", shown: i });
      setFocus(foc);
    }, 110);
    later(() => setView((v) => ({ ...v, ph: "idle" })), 140);
  };

  return (
    <div {...NOTCHSET_ROOT} ref={root} data-slot="code-block" className={cn("border border-solid border-foreground bg-background text-foreground", className)}>
      <div className="flex min-h-12 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-0 border-b border-solid border-[var(--notchset-rule,var(--border))] py-2 ps-3.5 pe-2">
        <svg aria-hidden width="12" height="14" viewBox="0 0 12 14" className="flex-none">
          <path d="M1 1 H7.5 L11 4.5 V13 H1 Z M7.5 1 V4.5 H11" fill="none" stroke="currentColor" strokeWidth="1.1" />
          <path d="M4.6 7.4 L3.2 8.8 L4.6 10.2 M7.4 7.4 L8.8 8.8 L7.4 10.2" fill="none" stroke="currentColor" strokeWidth="1" />
        </svg>
        <span className="font-mono text-[12px] font-medium tracking-[0.02em] whitespace-nowrap">{file.filename}</span>
        <span className="flex items-center gap-1 font-mono text-[10px] tracking-[0.1em] whitespace-nowrap text-muted-foreground">
          ·<RollingLabel text={String(lines.length)} height={12} className="text-[10px]" />
          LINES
        </span>
        <span className="flex-1" />
        {files.length > 1 && (
          <SegmentedControl aria-label="Language" size="sm" segment={70} className="min-h-[30px]" options={files.map((f) => ({ value: f.lang, label: f.label }))} value={files[current]!.lang} onValueChange={(v) => switchTo(files.findIndex((f) => f.lang === v))} />
        )}
      </div>
      <div
        role="region"
        aria-label={`${file.filename} code`}
        className={cn("relative py-3 font-mono text-[12px] leading-5 [scrollbar-width:thin]", wrap ? "overflow-x-hidden" : "overflow-x-auto")}
        style={{
          opacity: view.ph === "idle" ? 1 : 0,
          transform: `translateY(${view.ph === "out" ? -6 : view.ph === "pre" ? 6 : 0}px)`,
          transition: view.ph === "pre" ? "none" : view.ph === "out" ? `opacity 100ms linear, transform 100ms ${TRACE}` : `opacity 200ms linear, transform 340ms ${SETTLE}`,
        }}
      >
        {lines.map((ln, i) => {
          const n = i + 1;
          const on = fs.has(n);
          return (
            <div
              key={`${view.shown}-${n}`}
              className={cn("flex", !wrap && "min-w-max")}
              style={{
                background: flash ? "var(--notchset-received-hover,var(--accent))" : on ? "var(--notchset-faceplate,var(--muted))" : "transparent",
                transition: flash ? "none" : `background-color 700ms linear ${i * 18}ms`,
              }}
            >
              <button
                {...OWN_SOUND}
                type="button"
                aria-label={`Line ${n}`}
                aria-pressed={on}
                onClick={(e) => {
                  playCue(e.currentTarget, "tick");
                  if (e.shiftKey && focus.anchor != null) setFocus({ lines: parseRange(`${focus.anchor}-${n}`, lines.length), anchor: focus.anchor });
                  else setFocus({ lines: on && fs.size === 1 ? [] : [n], anchor: n });
                }}
                className={cn(
                  `notchset-focus`,
                  "w-11 flex-none cursor-pointer border-0 bg-transparent p-0 pe-3.5 text-end font-mono text-[11px] leading-5 tabular-nums transition-[color] duration-(--notchset-fade) ease-(--notchset-ease-fade) [--notchset-focus-inset:-1px] hover:text-foreground",
                  on ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {n}
              </button>
              <span className={cn("pe-4", wrap ? "min-w-0 [overflow-wrap:anywhere] whitespace-pre-wrap" : "whitespace-pre")}>
                {ln === "" ? " " : tokenize(ln, file.lang).map((t, k) => (
                  <span key={k} className={TONE[t.k]}>
                    {t.t}
                  </span>
                ))}
              </span>
            </div>
          );
        })}
      </div>
      <div className="flex h-11 items-center gap-2.5 border-0 border-t border-solid border-[var(--notchset-rule,var(--border))] ps-3.5 pe-2">
        <span aria-live="polite" className={cn("min-w-0 flex-1 font-mono text-[10px] tracking-[0.08em] whitespace-nowrap", fs.size ? "text-foreground" : "text-muted-foreground")}>
          {range}
        </span>
        <button
          {...OWN_SOUND}
          type="button"
          onClick={async (e) => {
            const el = e.currentTarget;
            const text = lines.join("\n");
            if (!(await copyText(text))) {
              playCue(el, "signal");
              return;
            }
            playCue(el, "done");
            setCopied(true);
            setFlash(true);
            later(() => setFlash(false), 30);
            later(() => setCopied(false), 1600);
            onCopy?.(text);
          }}
          className={cn(`notchset-focus`, "flex h-[30px] cursor-pointer items-center gap-[7px] border border-solid border-foreground bg-transparent px-2.5 font-mono text-[11px] font-medium tracking-[0.08em] whitespace-nowrap text-foreground [--notchset-focus-inset:-3px]")}
        >
          <svg aria-hidden width="11" height="11" viewBox="0 0 12 12">
            <rect x="3.5" y="3.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.1" />
            <path d="M1.5 8 V1.5 H8" fill="none" stroke="currentColor" strokeWidth="1.1" />
          </svg>
          {copied ? `✓ COPIED ${lines.length} LINES` : "COPY"}
        </button>
      </div>
    </div>
  );
}

export { CodeBlock };
