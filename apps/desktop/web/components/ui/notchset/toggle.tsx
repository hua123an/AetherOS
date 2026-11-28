"use client";

/**
 * Toggle (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/toggle
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Toggle as TogglePrimitive } from "radix-ui";
import type { VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { OWN_SOUND, NOTCHSET_ROOT, playCue, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";
import { LatchFace, LatchFrame, TOGGLE_FOCUS, toggleVariants, usePressedState } from "@/lib/beautiful-ui/notchset/toggle";

/*
 * Notchset Toggle (Radix build). shadcn's Toggle in Notchset; variant="latch" is the instrument latch:
 * a 96×40 key that stays down on its plate while on, its node lit, its sub-label flipping to ON.
 * Same exports, variants, sizes and data-slot as shadcn. The primitive owns the pressed state; the
 * latch reads it back, so it never disagrees (in a toggle group too).
 */

function Toggle({
  className,
  variant = "default",
  size = "default",
  description,
  onLabel,
  node,
  onPressedChange,
  children,
  ref,
  ...props
}: React.ComponentProps<typeof TogglePrimitive.Root> &
  VariantProps<typeof toggleVariants> & {
    /** The latch's sub-label while off ("LOGS"); it flips to `onLabel` while on. */
    description?: string;
    onLabel?: string;
    /** The latch's node above the key. Default true. */
    node?: boolean;
  }) {
  const [on, setEl] = usePressedState(Boolean(props.pressed ?? props.defaultPressed));
  const keyRef = React.useRef<HTMLButtonElement>(null);
  const composed = useComposedRefs<HTMLButtonElement>(ref, keyRef);
  const refs = useComposedRefs<HTMLButtonElement>(composed, setEl);
  const key = (
    <TogglePrimitive.Root
      {...(variant === "latch" ? OWN_SOUND : NOTCHSET_ROOT)}
      ref={refs}
      data-slot="toggle"
      data-variant={variant}
      data-size={size}
      onPressedChange={(next) => {
        onPressedChange?.(next);
        playCue(keyRef.current, variant === "latch" ? "latch" : "tick");
      }}
      className={cn(TOGGLE_FOCUS, toggleVariants({ variant, size }), className)}
      {...props}
    >
      {variant === "latch" ? (
        <LatchFace on={on} description={description} onLabel={onLabel}>
          {children}
        </LatchFace>
      ) : (
        children
      )}
    </TogglePrimitive.Root>
  );
  return variant === "latch" ? (
    <LatchFrame on={on} node={node}>
      {key}
    </LatchFrame>
  ) : (
    key
  );
}

export { Toggle, toggleVariants };
