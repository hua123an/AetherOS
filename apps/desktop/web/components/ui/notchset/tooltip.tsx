"use client";

/**
 * Tooltip (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/tooltip
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, useNotchsetPortal } from "@/lib/beautiful-ui/notchset/instrument";
import { InTooltipProvider, TooltipInfoGlyph, TooltipKicker, TooltipLeader, tooltipContentClass, tooltipInfoClass } from "@/lib/beautiful-ui/notchset/tooltip";

/*
 * Notchset Tooltip (Radix build). shadcn's Tooltip, same parts, in Notchset: an ink tag on a 9px
 * leader with a round pointer, opening after 320ms of hover or on focus. TooltipKicker adds the mono
 * line; TooltipInfo is the designed 40px info key. Never put interactive content in a tooltip.
 */

function TooltipProvider({ delayDuration = 320, ...props }: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <InTooltipProvider value>
      <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />
    </InTooltipProvider>
  );
}

function Tooltip(props: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const root = <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
  // Radix needs a provider: use the caller's, so its delays and skip-delay are shared; else bring one.
  return React.useContext(InTooltipProvider) ? root : <TooltipProvider>{root}</TooltipProvider>;
}

function TooltipTrigger(props: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger {...OWN_SOUND} data-slot="tooltip-trigger" {...props} />;
}

/** The designed trigger: a 40px info key. Give it an aria-label that asks the question it answers. */
function TooltipInfo({ className, ...props }: Omit<React.ComponentProps<typeof TooltipPrimitive.Trigger>, "children" | "asChild">) {
  return (
    <TooltipTrigger className={cn(`notchset-focus`, tooltipInfoClass, className)} {...props}>
      <TooltipInfoGlyph />
    </TooltipTrigger>
  );
}

function TooltipContent({
  className,
  side = "top",
  sideOffset = 9,
  align = "center",
  collisionPadding = 8,
  container,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & { container?: React.ComponentProps<typeof TooltipPrimitive.Portal>["container"] }) {
  const scoped = useNotchsetPortal();
  return (
    <TooltipPrimitive.Portal container={container ?? scoped}>
      <TooltipPrimitive.Content
        {...NOTCHSET_ROOT}
        data-slot="tooltip-content"
        side={side}
        sideOffset={sideOffset}
        align={align}
        collisionPadding={collisionPadding}
        className={cn(tooltipContentClass, className)}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow asChild width={6} height={9}>
          <TooltipLeader />
        </TooltipPrimitive.Arrow>
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipInfo, TooltipKicker, TooltipProvider, TooltipTrigger };
