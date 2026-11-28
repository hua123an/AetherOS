import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Scanner } from "@/lib/beautiful-ui/notchset/instrument";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/root";
import { RollingLabel } from "@/lib/beautiful-ui/notchset/calendar";

/*
 * Notchset Badge (no primitive, one file for both builds). Square, 22px, mono caps, with
 * a node per tone: ready (ink fill, filled node), review (field, ring), running (the scanner),
 * attention (signal, the only signal tone), tag (rule, no node), count (an ink box of digits that
 * roll). Server-safe like shadcn's (badgeVariants works anywhere); LiveBadge, a badge that walks
 * through states, lives in lib/live-badge.tsx.
 *
 * shadcn's contract first: `variant` (default, secondary, destructive, outline, ghost, link), default
 * "default", `data-variant`, and `render` to compose another element (as Base UI's useRender does).
 * `tone` is Notchset's addition: it adds the node and wins over `variant` when both are given.
 */

export const badgeVariants = cva(
  "inline-flex h-[22px] items-center gap-1.5 border border-solid px-2 font-mono text-[11px] font-medium tracking-[0.08em] whitespace-nowrap uppercase transition-[background-color,border-color,color] duration-(--notchset-fade) ease-(--notchset-ease-fade)",
  {
    variants: {
      variant: {
        default: "border-foreground bg-foreground text-background",
        secondary: "border-[var(--notchset-control-edge,var(--input))] bg-[var(--notchset-faceplate,var(--secondary))] text-foreground",
        destructive: "border-[var(--notchset-signal,var(--destructive))] bg-[var(--notchset-signal,var(--destructive))] text-[color:var(--notchset-on-signal,white)]",
        outline: "border-foreground bg-transparent text-foreground",
        ghost: "border-transparent bg-transparent text-foreground hover:bg-accent",
        link: "border-transparent bg-transparent px-0 text-foreground underline-offset-4 hover:underline",
      },
      tone: {
        ready: "border-foreground bg-foreground text-background",
        review: "border-[var(--notchset-control-edge,var(--input))] bg-[var(--notchset-faceplate,var(--muted))] text-foreground",
        running: "border-foreground bg-transparent text-foreground",
        attention: "border-[var(--notchset-signal-text,var(--destructive))] bg-transparent text-[var(--notchset-signal-text,var(--destructive))]",
        tag: "border-[var(--notchset-rule,var(--border))] bg-transparent text-muted-foreground",
        count: "border-foreground bg-transparent pe-[3px] text-foreground",
      },
    },
    defaultVariants: { variant: "default" },
  },
);
export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;
export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

function BadgeNode({ tone }: { tone: BadgeTone }) {
  if (tone === "running") return <Scanner height={9} />;
  if (tone === "tag" || tone === "count") return null;
  return (
    <svg aria-hidden width="7" height="7" viewBox="0 0 7 7" className="flex-none overflow-visible">
      {tone === "review" ? (
        <circle cx="3.5" cy="3.5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.1" />
      ) : (
        <circle cx="3.5" cy="3.5" r="3.5" className={tone === "attention" ? "fill-[var(--notchset-signal,var(--destructive))]" : "fill-current"} />
      )}
    </svg>
  );
}

function Badge({
  variant = "default",
  tone,
  count,
  render,
  className,
  children,
  ...props
}: React.ComponentProps<"span"> & {
  variant?: BadgeVariant;
  tone?: BadgeTone;
  count?: number;
  /** Render as another element (a link, a button), keeping the badge's props: `render={<a href="/x" />}`. */
  render?: React.ReactElement<Record<string, unknown>>;
}) {
  const classes = cn(tone ? badgeVariants({ variant: null, tone }) : badgeVariants({ variant }), className);
  const inner = (
    <>
      {tone && <BadgeNode tone={tone} />}
      {children}
      {tone === "count" && count != null && (
        <span className="flex h-3.5 min-w-4 items-center justify-center bg-foreground px-[3px] text-background">
          <RollingLabel text={String(count)} height={14} className="text-[11px]" />
        </span>
      )}
    </>
  );
  const shared = { ...NOTCHSET_ROOT, "data-slot": "badge", "data-variant": tone ? undefined : variant, "data-tone": tone, ...props };
  if (render && React.isValidElement(render)) {
    return React.cloneElement(render, { ...shared, className: cn(classes, render.props.className as string | undefined) }, inner);
  }
  return (
    <span {...shared} className={classes}>
      {inner}
    </span>
  );
}

export { LiveBadge } from "@/lib/beautiful-ui/notchset/live-badge";
export { Badge, BadgeNode };
