"use client";

/**
 * Avatar (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/avatar
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset Avatar (no primitive, one file for both builds). Round, in three sizes
 * (28, 40, 56px) with mono initials at a third of the size, in a tone picked from the person's id
 * (ink, line, soft), or an agent's reticle. A photo cross-fades over the initials once it loads and
 * falls back on error. Presence sits bottom-right: a background halo cuts the node out of the edge;
 * on is filled, away a ring, off shrinks away (320ms pop).
 */

const POP = "cubic-bezier(.34,1.9,.5,1)";
const SIZES = { s: [28, 6], m: [40, 8], l: [56, 11], sm: [28, 6], default: [40, 8], lg: [56, 11] } as const;
type AvatarSize = keyof typeof SIZES;
export type Presence = "on" | "away" | "off";
export type AvatarTone = "ink" | "line" | "soft";

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase())
    .slice(0, 2)
    .join("");
/** A tone from the id, so a person keeps theirs everywhere. */
export const toneFor = (id: string): AvatarTone => (["ink", "line", "soft"] as const)[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % 3]!;

const TONE: Record<AvatarTone | "agent", string> = {
  ink: "border-foreground bg-foreground text-background",
  line: "border-foreground bg-background text-foreground",
  soft: "border-[var(--notchset-received-hover,var(--accent))] bg-[var(--notchset-received-hover,var(--accent))] text-foreground",
  agent: "border-foreground bg-transparent text-foreground",
};

/** The presence node and its halo; `inset` moves it inside the circle (groups). */
export function PresenceNode({ presence, node, inset }: { presence: Presence; node: number; inset?: number }) {
  const r = node / 2;
  const halo = node <= 6 ? 1.5 : 2;
  const off = inset ?? (node <= 6 ? -2 : node >= 11 ? 0 : -1);
  const t = `r 320ms ${POP}, fill 160ms linear, stroke-width 160ms linear`;
  return (
    <svg aria-hidden width={node + 4} height={node + 4} className="absolute overflow-visible" style={{ insetInlineEnd: off, bottom: off }}>
      <circle cx="50%" cy="50%" className="fill-background" style={{ r: presence === "off" ? 0 : r + halo, transition: t }} />
      <circle cx="50%" cy="50%" className={cn("stroke-foreground", presence === "on" ? "fill-foreground" : "fill-background")} strokeWidth={presence === "away" ? 1.2 : 0} style={{ r: presence === "off" ? 0 : presence === "away" ? r - 0.6 : r, transition: t }} />
    </svg>
  );
}

function AgentReticle() {
  return (
    <svg aria-hidden width="100%" height="100%" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="20" cy="20" r="2.6" fill="currentColor" />
      <path d="M20 4 V9 M20 31 V36 M4 20 H9 M31 20 H36" strokeWidth="1" className="stroke-[var(--notchset-control-edge,var(--input))]" />
    </svg>
  );
}

/*
 * shadcn's compound Avatar: <Avatar><AvatarImage src alt /><AvatarFallback>JO</AvatarFallback></Avatar>,
 * sizes sm/default/lg. The image shows once it has loaded; until then (or if it fails) the fallback does.
 */
const AvatarImageState = React.createContext<{ status: "idle" | "loaded" | "failed"; set: (s: "idle" | "loaded" | "failed") => void } | null>(null);

function AvatarImage({ className, src, onLoad, onError, ...props }: React.ComponentProps<"img">) {
  const ctx = React.useContext(AvatarImageState);
  if (!src || ctx?.status === "failed") return null;
  return (
    <img
      alt=""
      data-slot="avatar-image"
      src={src}
      onLoad={(e) => {
        ctx?.set("loaded");
        onLoad?.(e);
      }}
      onError={(e) => {
        ctx?.set("failed");
        onError?.(e);
      }}
      className={cn("absolute inset-0 size-full rounded-full object-cover transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)", className)}
      style={{ opacity: ctx?.status === "loaded" ? 1 : 0 }}
      {...props}
    />
  );
}

function AvatarFallback({ className, ...props }: React.ComponentProps<"span">) {
  const ctx = React.useContext(AvatarImageState);
  if (ctx?.status === "loaded") return null;
  return <span data-slot="avatar-fallback" className={cn("flex size-full items-center justify-center rounded-full", className)} {...props} />;
}

/** A small mark on the avatar's edge (a status or a count), as shadcn's AvatarBadge. */
function AvatarBadge({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="avatar-badge" className={cn("absolute -end-0.5 -bottom-0.5 flex size-3 items-center justify-center rounded-full bg-foreground text-background ring-2 ring-background", className)} {...props} />;
}

function AvatarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="avatar-group" className={cn("flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background", className)} {...props} />;
}

function AvatarGroupCount({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn("relative flex size-10 flex-none items-center justify-center rounded-full border border-dashed border-foreground bg-background font-mono text-[11px] font-medium tabular-nums ring-2 ring-background", className)}
      {...props}
    />
  );
}

function CompoundAvatar({ size = "default", className, children, style, ...props }: React.ComponentProps<"span"> & { size?: AvatarSize }) {
  const [status, set] = React.useState<"idle" | "loaded" | "failed">("idle");
  const [px] = SIZES[size];
  return (
    <AvatarImageState value={{ status, set }}>
      <span
        {...NOTCHSET_ROOT}
        data-slot="avatar"
        data-size={size}
        className={cn("relative inline-flex flex-none items-center justify-center rounded-full border border-solid border-foreground bg-background font-mono font-medium tracking-[0.02em] text-foreground", className)}
        style={{ width: px, height: px, fontSize: Math.max(10, Math.round(px * 0.32)), ...style }}
        {...props}
      >
        {children}
      </span>
    </AvatarImageState>
  );
}

type NamedAvatarProps = Omit<React.ComponentProps<"span">, "children"> & {
  name: string;
  src?: string;
  size?: AvatarSize;
  /** Default: picked from the name. */
  tone?: AvatarTone;
  kind?: "person" | "agent";
  presence?: Presence;
};

/** With `name`: Notchset's avatar (initials, tone, presence, agent). With children: shadcn's compound avatar. */
function Avatar(props: NamedAvatarProps | (React.ComponentProps<"span"> & { size?: AvatarSize; name?: undefined })) {
  if (props.name === undefined) return <CompoundAvatar {...(props as React.ComponentProps<"span"> & { size?: AvatarSize })} />;
  return <NamedAvatar {...(props as NamedAvatarProps)} />;
}

function NamedAvatar({ name, src, size = "m", tone, kind = "person", presence, className, ...props }: NamedAvatarProps) {
  const [px, node] = SIZES[size];
  // The image's state belongs to the src it was for: a new src is tried afresh.
  const [img, setImg] = React.useState<{ src?: string; state: "loaded" | "failed" } | null>(null);
  const loaded = img?.src === src && img?.state === "loaded";
  const failed = img?.src === src && img?.state === "failed";
  const label = presence ? `${name}, ${kind === "agent" ? { on: "active", away: "idle", off: "paused" }[presence] : { on: "online", away: "away", off: "offline" }[presence]}` : name;
  return (
    <span
      {...NOTCHSET_ROOT}
      role="img"
      aria-label={label}
      data-slot="avatar"
      data-size={size}
      className={cn("relative inline-flex flex-none items-center justify-center rounded-full border border-solid font-mono font-medium tracking-[0.02em]", TONE[kind === "agent" ? "agent" : (tone ?? toneFor(name))], className)}
      style={{ width: px, height: px, fontSize: Math.max(10, Math.round(px * 0.32)) }}
      {...props}
    >
      {kind === "agent" ? <AgentReticle /> : <span aria-hidden>{initials(name)}</span>}
      {src && !failed && (
        <img
          src={src}
          alt=""
          onLoad={() => setImg({ src, state: "loaded" })}
          onError={() => setImg({ src, state: "failed" })}
          className="absolute inset-0 size-full rounded-full object-cover transition-opacity duration-(--notchset-fade) ease-(--notchset-ease-fade)"
          style={{ opacity: loaded ? 1 : 0 }}
        />
      )}
      {presence && <PresenceNode presence={presence} node={node} />}
    </span>
  );
}

export { Avatar, AvatarBadge, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage };
