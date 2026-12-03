"use client";

/**
 * Text Reveal (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/text-reveal
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, motionOff, frames, wait } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Text Reveal (no primitive, one file for both builds). A condensed headline in
 * explicit lines, revealed five ways: ROLL (letters rise out of their cells, 26ms apart), LINES (each
 * line's words rise together, 150ms a line), TRACE (an ink rule draws under each word, the word wipes
 * open behind it, the rule fades), STRETCH (words narrow from 125% to their width), DECODE (letters
 * cycle glyphs and land left to right). Replays render a still "pre" state, then play two frames later.
 */

const ROLL = "cubic-bezier(.34,1.15,.5,1)";
const TRACE = "cubic-bezier(.7,0,.25,1)";
const UNROLL = "cubic-bezier(.16,1,.3,1)";
const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#/+";

export type RevealMode = "roll" | "lines" | "trace" | "stretch" | "decode";
// Display size scales down on narrow screens (lines never wrap, so a fixed 58px ran off a phone).
export const headlineClass = "font-sans text-[clamp(24px,7vw,58px)] leading-[.94] font-extrabold uppercase [font-stretch:62%]";

/** pre → go: run on mount, when in view, or when replayKey changes. Returns the phase and decode clock. */
export function useReplay({ trigger, replayKey, decode, decodeMs = 0, root }: { trigger: "mount" | "inView" | "manual"; replayKey?: number; decode?: boolean; /** When the last decoded letter lands; the clock stops there. */ decodeMs?: number; root: React.RefObject<HTMLElement | null> }) {
  const [phase, setPhase] = React.useState<"pre" | "go" | "done">(trigger === "manual" ? "done" : "pre");
  const [t, setT] = React.useState(0);
  const [inView, setInView] = React.useState(trigger !== "inView");
  React.useEffect(() => {
    if (trigger !== "inView" || !root.current) return;
    const io = new IntersectionObserver(
      ([e]) => {
        // Only once 60% is really in view (the first callback fires for any overlap).
        if (e?.isIntersecting && e.intersectionRatio >= 0.6) {
          setInView(true);
          io.disconnect();
        }
      },
      { threshold: 0.6 },
    );
    io.observe(root.current);
    return () => io.disconnect();
  }, [trigger, root]);
  React.useEffect(() => {
    if (!inView || (trigger === "manual" && replayKey == null)) return;
    if (motionOff(root.current)) {
      const id = requestAnimationFrame(() => setPhase("done"));
      return () => cancelAnimationFrame(id);
    }
    return frames(
      () => {
        setPhase("pre");
        setT(0);
      },
      wait,
      () => setPhase("go"),
    );
  }, [inView, replayKey, trigger, root]);
  React.useEffect(() => {
    if (!decode || phase !== "go") return;
    const start = performance.now();
    const iv = setInterval(() => {
      const elapsed = performance.now() - start;
      setT(elapsed);
      // Every letter has landed: stop re-rendering.
      if (elapsed >= decodeMs) {
        clearInterval(iv);
        setPhase("done");
      }
    }, 45);
    return () => clearInterval(iv);
  }, [decode, decodeMs, phase]);
  return { phase, t };
}

function TextReveal({
  lines,
  mode = "roll",
  trigger = "mount",
  replayKey,
  as: Tag = "h2",
  className,
}: {
  /** Explicit lines of words. */
  lines: readonly (readonly string[])[];
  mode?: RevealMode;
  trigger?: "mount" | "inView" | "manual";
  /** Change it to replay. */
  replayKey?: number;
  as?: "h1" | "h2" | "h3" | "p" | "div";
  className?: string;
}) {
  const root = React.useRef<HTMLElement>(null);
  // Decode lands letter i at 160 + i × 55ms; the clock runs until the last one.
  const letterCount = lines.reduce((n, l) => n + l.reduce((m, w) => m + [...w].length, 0), 0);
  const { phase, t } = useReplay({ trigger, replayKey, decode: mode === "decode", decodeMs: 160 + Math.max(0, letterCount - 1) * 55 + 45, root });
  const pre = phase === "pre";
  const still = phase !== "go";
  let letter = 0;
  let word = 0;
  const sentence = lines.map((l) => l.join(" ")).join(" ");

  return (
    <Tag {...NOTCHSET_ROOT} ref={root as React.Ref<never>} data-slot="text-reveal" data-mode={mode} className={cn(headlineClass, "text-foreground", className)}>
      {/* The words, read once in order (the animated letters below are hidden from assistive tech). */}
      <span className="sr-only">{sentence}</span>
      {lines.map((l, li) => (
        <span key={li} aria-hidden className={cn("block", mode === "lines" && "overflow-hidden")}>
          {l.map((w, wi) => {
            const k = word++;
            const chars = [...w];
            const wordStyle: React.CSSProperties =
              mode === "lines"
                ? { transform: pre ? "translateY(108%)" : "none", transition: still ? "none" : `transform 680ms ${ROLL} ${li * 150 + wi * 40}ms` }
                : mode === "stretch"
                  ? { fontStretch: pre ? "125%" : "62%", opacity: pre ? 0 : 1, transition: still ? "none" : `font-stretch 760ms ${UNROLL} ${k * 80}ms, opacity 280ms linear ${k * 80}ms` }
                  : mode === "trace"
                    ? { clipPath: pre ? "inset(-12% 100% -12% 0)" : "inset(-12% 0 -12% 0)", transition: still ? "none" : `clip-path 380ms ${TRACE} ${k * 120 + 200}ms` }
                    : {};
            return (
              <span key={wi} className="relative me-[.2em] inline-block">
                <span className="inline-block" style={wordStyle}>
                  {chars.map((ch, ci) => {
                    const i = letter++;
                    if (mode === "roll")
                      return (
                        <span key={ci} className="inline-block overflow-hidden align-bottom">
                          <span className="inline-block" style={{ transform: pre ? "translateY(105%)" : "none", transition: still ? "none" : `transform 620ms ${ROLL} ${i * 26}ms` }}>
                            {ch}
                          </span>
                        </span>
                      );
                    if (mode === "decode") {
                      const landed = phase === "done" || (phase === "go" && t >= 160 + i * 55);
                      return (
                        <span key={ci} className={landed ? undefined : "text-[var(--notchset-control-edge,var(--input))]"}>
                          {landed ? ch : GLYPHS[(Math.floor(t / 45) * 7 + i * 13) % GLYPHS.length]}
                        </span>
                      );
                    }
                    return <React.Fragment key={ci}>{ch}</React.Fragment>;
                  })}
                </span>
                {mode === "trace" && (
                  <span
                    className="pointer-events-none absolute inset-x-0 bottom-[.04em] h-[3px] origin-left bg-foreground"
                    style={{
                      transform: pre ? "scaleX(0)" : "scaleX(1)",
                      opacity: pre ? 1 : 0,
                      transition: still ? "none" : `transform 300ms ${TRACE} ${k * 120}ms, opacity 240ms linear ${k * 120 + 640}ms`,
                    }}
                  />
                )}
              </span>
            );
          })}
        </span>
      ))}
    </Tag>
  );
}

export { TextReveal };
