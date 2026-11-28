"use client";

/**
 * Accordion (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/accordion
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Accordion as AccordionPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, playCue } from "@/lib/beautiful-ui/notchset/instrument";
import { AccordionPanelFace, AccordionTriggerFace, accordionClass, accordionItemClass, accordionTriggerClass, type AccordionItemData } from "@/lib/beautiful-ui/notchset/accordion";

/*
 * Notchset Accordion (Radix build). shadcn's Accordion (Accordion, AccordionItem,
 * AccordionTrigger, AccordionContent), in Notchset: indexed triggers with a plus/minus node, and
 * panels with a rail that traces down to a node. Pass `items` for the whole list in one line.
 */

type PrimitiveProps = React.ComponentProps<typeof AccordionPrimitive.Root>;
/** Radix needs `type`; left out, it's single and collapsible, as the Base UI build behaves. */
type RootProps = (PrimitiveProps | (Omit<Extract<PrimitiveProps, { type: "single" }>, "type"> & { type?: undefined })) & { items?: readonly AccordionItemData[] };

function Accordion({ className, items, children, ...props }: RootProps) {
  const onValueChange = (props as { onValueChange?: (v: never) => void }).onValueChange;
  return (
    <AccordionPrimitive.Root
      {...NOTCHSET_ROOT}
      data-slot="accordion"
      className={cn(accordionClass, className)}
      {...((props.type ? props : { type: "single", collapsible: true, ...props }) as PrimitiveProps)}
      onValueChange={(value: never) => {
        onValueChange?.(value);
        playCue(document.activeElement, "tick");
      }}
    >
      {items
        ? items.map((it) => (
            <AccordionItem key={it.id} value={it.id} disabled={it.disabled}>
              <AccordionTrigger>{it.title}</AccordionTrigger>
              <AccordionContent meta={it.meta}>{it.content}</AccordionContent>
            </AccordionItem>
          ))
        : children}
    </AccordionPrimitive.Root>
  );
}

function AccordionItem({ className, ...props }: React.ComponentProps<typeof AccordionPrimitive.Item>) {
  return <AccordionPrimitive.Item data-slot="accordion-item" className={cn(accordionItemClass, className)} {...props} />;
}

function AccordionTrigger({ className, children, ...props }: React.ComponentProps<typeof AccordionPrimitive.Trigger>) {
  return (
    <AccordionPrimitive.Header className="flex">
      <AccordionPrimitive.Trigger {...OWN_SOUND} data-slot="accordion-trigger" className={cn(accordionTriggerClass, className)} {...props}>
        <AccordionTriggerFace>{children}</AccordionTriggerFace>
      </AccordionPrimitive.Trigger>
    </AccordionPrimitive.Header>
  );
}

function AccordionContent({ className, children, meta, ...props }: React.ComponentProps<typeof AccordionPrimitive.Content> & { meta?: React.ReactNode }) {
  return (
    <AccordionPrimitive.Content
      data-slot="accordion-content"
      className={cn("overflow-hidden data-[state=closed]:animate-[notchset-accordion-up_260ms_var(--notchset-ease-travel)] data-[state=open]:animate-[notchset-accordion-down_420ms_var(--notchset-ease-unfold)]", className)}
      {...props}
    >
      <AccordionPanelFace meta={meta}>{children}</AccordionPanelFace>
    </AccordionPrimitive.Content>
  );
}

export { Accordion, AccordionContent, AccordionItem, AccordionTrigger };
export type { AccordionItemData };
