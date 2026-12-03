import * as React from "react";
import { Slot } from "radix-ui";

/**
 * Decorations around children that keep Radix's asChild working: returned as the part's direct
 * children (an array, not a wrapper), so Slot finds the Slottable and merges the part into it.
 * Used by the Radix builds only; Base UI parts compose through `render` instead.
 */
export function decorate(asChild: boolean | undefined, children: React.ReactNode, before?: React.ReactNode, after?: React.ReactNode): React.ReactNode[] {
  return [
    before !== undefined && <React.Fragment key="before">{before}</React.Fragment>,
    asChild ? <Slot.Slottable key="child">{children}</Slot.Slottable> : <React.Fragment key="child">{children}</React.Fragment>,
    after !== undefined && <React.Fragment key="after">{after}</React.Fragment>,
  ].filter(Boolean) as React.ReactNode[];
}
