"use client";

/**
 * Select (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/select
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { NOTCHSET_ROOT, OWN_SOUND, playCue, useNotchsetPortal } from "@/lib/beautiful-ui/notchset/instrument";
import { MenuBody, menuLabelClass, menuSeparatorClass } from "@/lib/beautiful-ui/notchset/menu";
import { SelectChevron, SelectItemFace, SelectLeader, SelectNode, SelectRail, SelectRoll, selectContentClass, selectItemClass, selectTriggerClass } from "@/lib/beautiful-ui/notchset/select";

/*
 * Notchset Select (Radix build). shadcn's Select, same parts, in Notchset: a 40px trigger whose value
 * rolls as it changes, a panel that unrolls under a leader, and 48px options on a rail with one dot
 * that travels to the picked option; the panel closes 400ms later so the move is seen. A disabled
 * option can say why (disabledReason), shown by SelectNote. Pass `items` (value → label) for the roll.
 */

type Items = Record<string, React.ReactNode> | readonly { value: string; label: React.ReactNode }[];
const SelectContext = React.createContext<{ value: string; label: React.ReactNode; note: string; setNote: (n: string) => void } | null>(null);

function Select({
  items,
  value: valueProp,
  defaultValue,
  onValueChange,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Root> & { items?: Items }) {
  const [ownValue, setOwnValue] = React.useState(defaultValue);
  const value = valueProp ?? ownValue;
  const [own, setOwn] = React.useState(defaultOpen);
  const open = openProp ?? own;
  const [note, setNote] = React.useState("");
  const picked = React.useRef(false);
  const close = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(close.current), []);
  React.useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 1800);
    return () => clearTimeout(t);
  }, [note]);
  const label =
    value == null ? null : Array.isArray(items) ? ((items as { value: string; label: React.ReactNode }[]).find((i) => i.value === value)?.label ?? null) : items ? ((items as Record<string, React.ReactNode>)[value] ?? null) : null;
  return (
    <SelectContext value={{ value: value ?? "", label, note, setNote }}>
      <SelectPrimitive.Root
        data-slot="select"
        value={value}
        onValueChange={(v) => {
          picked.current = true;
          setOwnValue(v);
          onValueChange?.(v);
          playCue(document.activeElement, "tick");
        }}
        open={open}
        onOpenChange={(next) => {
          clearTimeout(close.current);
          onOpenChange?.(next);
          if (next) {
            picked.current = false;
            setOwn(true);
            playCue(document.activeElement, "tick");
          } else if (picked.current) {
            // Let the dot travel to the picked option before the panel rolls up.
            picked.current = false;
            close.current = setTimeout(() => setOwn(false), 400);
          } else setOwn(false);
        }}
        {...props}
      />
    </SelectContext>
  );
}

function SelectGroup(props: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

function SelectValue({ placeholder, className, ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  const ctx = React.useContext(SelectContext);
  // Radix's SelectValue drops the className it is given (it only applies
  // pointerEvents), so the flex-1 that lets the trigger lay the value out was
  // lost and the label collapsed to 0px. Own the wrapper instead; the trigger's
  // placeholder state and aria still come from Radix itself.
  // With labels known (items), the value rolls; otherwise Radix shows the item's own text.
  if (ctx?.label == null)
    return (
      <span data-slot="select-value" className={cn("min-w-0 flex-1 truncate font-sans text-[13.5px] font-medium", className)}>
        <SelectPrimitive.Value placeholder={placeholder} {...props} />
      </span>
    );
  return (
    <span data-slot="select-value" className={cn("flex min-w-0 flex-1", className)}>
      <SelectRoll rollKey={ctx.value}>{ctx.label}</SelectRoll>
    </span>
  );
}

function SelectTrigger({ className, children, meta, size = "default", ...props }: React.ComponentProps<typeof SelectPrimitive.Trigger> & { meta?: React.ReactNode; size?: "sm" | "default" }) {
  return (
    <SelectPrimitive.Trigger {...NOTCHSET_ROOT} data-slot="select-trigger" data-size={size} className={cn(`notchset-focus`, selectTriggerClass, size === "sm" && "h-8", className)} {...props}>
      <SelectNode />
      {children}
      {meta && <span className="flex-none font-mono text-[11px] tracking-[0.04em] whitespace-nowrap text-muted-foreground tabular-nums">{meta}</span>}
      <SelectPrimitive.Icon asChild>
        <span className="flex">
          <SelectChevron />
        </span>
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({ className, children, position = "popper", sideOffset = 8, align = "start", container, ...props }: React.ComponentProps<typeof SelectPrimitive.Content> & { container?: React.ComponentProps<typeof SelectPrimitive.Portal>["container"] }) {
  const scoped = useNotchsetPortal();
  return (
    <SelectPrimitive.Portal container={container ?? scoped}>
      <SelectPrimitive.Content {...NOTCHSET_ROOT} data-slot="select-content" position={position} sideOffset={sideOffset} align={align} collisionPadding={8} className={cn(selectContentClass, className)} {...props}>
        <SelectLeader />
        <div className="min-h-0 overflow-hidden">
          <SelectPrimitive.Viewport className="relative">
            <MenuBody className="py-1">
              {children}
              <SelectRail selectedAttr='data-state="checked"' />
            </MenuBody>
          </SelectPrimitive.Viewport>
        </div>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return <SelectPrimitive.Label data-slot="select-label" className={cn(menuLabelClass, className)} {...props} />;
}

function SelectItem({
  className,
  children,
  meta,
  tag,
  signalTag,
  disabledReason,
  disabled,
  onPointerDown,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item> & { meta?: React.ReactNode; tag?: React.ReactNode; signalTag?: boolean; disabledReason?: string }) {
  const ctx = React.useContext(SelectContext);
  return (
    <SelectPrimitive.Item
      {...OWN_SOUND}
      data-slot="select-item"
      disabled={disabled}
      title={disabled ? disabledReason : undefined}
      onPointerDown={(e) => {
        onPointerDown?.(e);
        if (disabled && disabledReason) {
          playCue(e.currentTarget, "signal");
          ctx?.setNote(disabledReason);
        }
      }}
      className={cn(selectItemClass, className)}
      {...props}
    >
      <SelectItemFace meta={meta} tag={tag} signalTag={signalTag}>
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      </SelectItemFace>
    </SelectPrimitive.Item>
  );
}

function SelectSeparator({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return <SelectPrimitive.Separator data-slot="select-separator" className={cn(menuSeparatorClass, className)} {...props} />;
}

/** The line under the select: your helper, or a disabled option's reason in signal for a moment. */
function SelectNote({ className, children, ...props }: React.ComponentProps<"span">) {
  const ctx = React.useContext(SelectContext);
  return (
    <span
      aria-live="polite"
      data-slot="select-note"
      className={cn("font-mono text-[11px] tracking-[0.04em] [text-wrap:pretty]", ctx?.note ? "text-[var(--notchset-signal-text,var(--destructive))]" : "text-muted-foreground", className)}
      {...props}
    >
      {ctx?.note || children}
    </span>
  );
}

function SelectScrollUpButton(props: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return <SelectPrimitive.ScrollUpButton data-slot="select-scroll-up-button" {...props} />;
}
function SelectScrollDownButton(props: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return <SelectPrimitive.ScrollDownButton data-slot="select-scroll-down-button" {...props} />;
}

export { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectNote, SelectScrollDownButton, SelectScrollUpButton, SelectSeparator, SelectTrigger, SelectValue };
