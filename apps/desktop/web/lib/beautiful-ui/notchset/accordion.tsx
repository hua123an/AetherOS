"use client";

import { cn } from "@/lib/utils";

/*
 * Notchset Accordion, shared by both builds: an ink rule on top and a rule between
 * items; each trigger carries its index (01, 02 … from a CSS counter), the title and a plus/minus
 * node whose vertical bar folds away when open. The panel opens on the primitive's own height,
 * a rail traces down its left edge to a node that blooms, and the answer settles in.
 */

export const accordionClass = "w-full border-t border-solid border-foreground [counter-reset:notchset-accordion]";
export const accordionItemClass = "border-b border-solid border-[var(--notchset-rule,var(--border))] [counter-increment:notchset-accordion] last:border-b-0";
export const accordionTriggerClass = cn(
  `notchset-focus`,
  "group/trigger flex min-h-12 w-full flex-1 cursor-pointer items-center gap-3.5 border-0 bg-transparent py-3 text-start text-foreground outline-none [--notchset-focus-inset:-3px] disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-14",
);

/** Whether the trigger is open, in either build's attribute. */

/** The trigger's inside: the index, the title (it nudges 3px on hover) and the plus/minus node. */
export function AccordionTriggerFace({ children }: { children: React.ReactNode }) {
  return (
    <>
      <span
        aria-hidden
        data-slot="accordion-index"
        className={cn(
          "w-5 flex-none font-mono text-[11px] tracking-[0.06em] text-muted-foreground tabular-nums transition-colors duration-(--notchset-fade) ease-(--notchset-ease-fade) before:content-[counter(notchset-accordion,decimal-leading-zero)] group-hover/trigger:text-foreground",
          "group-data-[panel-open]/trigger:text-foreground group-data-[state=open]/trigger:text-foreground",
        )}
      />
      <span className="min-w-0 flex-1 font-sans text-[14.5px] leading-[1.35] font-medium transition-transform duration-[260ms] ease-[cubic-bezier(.34,1.5,.5,1)] group-hover/trigger:translate-x-[3px] rtl:group-hover/trigger:-translate-x-[3px]">{children}</span>
      <svg aria-hidden data-slot="accordion-node" width="13" height="13" viewBox="0 0 13 13" className="flex-none overflow-visible">
        <circle
          cx="6.5"
          cy="6.5"
          r="5"
          fill="none"
          strokeWidth="1"
          className={cn("stroke-[var(--notchset-control-edge,var(--input))] transition-[stroke] duration-(--notchset-fade) ease-(--notchset-ease-fade) group-hover/trigger:stroke-foreground", "group-data-[panel-open]/trigger:stroke-foreground group-data-[state=open]/trigger:stroke-foreground")}
        />
        <path d="M4 6.5 H9" stroke="currentColor" strokeWidth="1.2" />
        <path
          d="M6.5 4 V9"
          stroke="currentColor"
          strokeWidth="1.2"
          className={cn("origin-center transition-transform duration-300 ease-[cubic-bezier(.34,1.5,.5,1)] [transform-box:fill-box]", "group-data-[panel-open]/trigger:scale-y-0 group-data-[state=open]/trigger:scale-y-0")}
        />
      </svg>
    </>
  );
}

/** The panel's inside: the rail and its node, the answer, and an optional meta line. */
export function AccordionPanelFace({ children, meta }: { children: React.ReactNode; meta?: React.ReactNode }) {
  return (
    <div className="relative ps-[34px] pe-4 pb-4">
      <span aria-hidden data-slot="accordion-rail" className="absolute start-[3.5px] top-0 bottom-4 w-px origin-top bg-foreground motion-safe:animate-[notchset-leader-y_520ms_var(--notchset-ease-travel)_80ms_both]" />
      <svg aria-hidden width="6" height="6" viewBox="0 0 6 6" className="absolute start-[1px] bottom-[13px] overflow-visible">
        <circle cx="3" cy="3" r="3" fill="currentColor" className="origin-center [transform-box:fill-box] motion-safe:animate-[notchset-bloom_360ms_var(--notchset-ease-bloom)_600ms_both]" />
      </svg>
      <div className="font-sans text-[13.5px] leading-[1.55] text-muted-foreground motion-safe:animate-[notchset-settle_420ms_var(--notchset-ease-settle)_140ms_both]">{children}</div>
      {meta && <div className="mt-2.5 font-mono text-[10px] tracking-[0.1em] text-foreground uppercase motion-safe:animate-[notchset-settle_420ms_var(--notchset-ease-settle)_200ms_both]">{meta}</div>}
    </div>
  );
}

export type AccordionItemData = { id: string; title: React.ReactNode; content: React.ReactNode; meta?: React.ReactNode; disabled?: boolean };
