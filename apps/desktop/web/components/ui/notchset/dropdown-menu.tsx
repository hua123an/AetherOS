"use client";

/**
 * Dropdown Menu (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/dropdown-menu
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { DropdownMenu as MenuPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { OWN_SOUND, NOTCHSET_ROOT, playCue, useNotchsetPortal } from "@/lib/beautiful-ui/notchset/instrument";
import {
  MenuBody,
  MenuCheck,
  MenuChevron,
  MenuFocusDot,
  MenuHeader,
  MenuHoldFace,
  MenuLeader,
  MenuRadio,
  MenuSlot,
  menuContentClass,
  menuItemClass,
  menuLabelClass,
  menuSeparatorClass,
  menuShortcutClass,
  menuSubContentClass,
  useMenuHold,
  type HoldLabels,
} from "@/lib/beautiful-ui/notchset/menu";
import { decorate } from "@/lib/beautiful-ui/notchset/slot-children";

/*
 * Notchset Dropdown Menu (Radix build). shadcn's Dropdown Menu, same exports and parts, in Notchset:
 * the popup unfolds under a leader line 9px from its trigger (on whichever side it opened) and
 * folds away on close, one field block glides to the highlighted row while a focus dot scales in,
 * checks trace and radios bloom, submenus unfold sideways, and the list scrolls within the room it
 * has. Notchset adds DropdownMenuHeader, DropdownMenuHoldItem, DropdownMenuMeta and an optional styled
 * trigger. asChild works as in shadcn: the row's decorations go inside your element.
 */

function DropdownMenu({ onOpenChange, ...props }: React.ComponentProps<typeof MenuPrimitive.Root>) {
  return (
    <MenuPrimitive.Root
      data-slot="dropdown-menu"
      onOpenChange={(open) => {
        onOpenChange?.(open);
        if (open) playCue(document.activeElement, "tick");
      }}
      {...props}
    />
  );
}

function DropdownMenuPortal({ container, ...props }: React.ComponentProps<typeof MenuPrimitive.Portal>) {
  const scoped = useNotchsetPortal();
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" container={container ?? scoped} {...props} />;
}

/** shadcn's trigger. With `label` it is the Notchset outline key: label, kbd box and a chevron. */
function DropdownMenuTrigger({ label, kbd, className, children, ...props }: React.ComponentProps<typeof MenuPrimitive.Trigger> & { label?: string; kbd?: string }) {
  if (label === undefined)
    return (
      <MenuPrimitive.Trigger {...OWN_SOUND} data-slot="dropdown-menu-trigger" className={className} {...props}>
        {children}
      </MenuPrimitive.Trigger>
    );
  return (
    <MenuPrimitive.Trigger
      {...NOTCHSET_ROOT}
      data-slot="dropdown-menu-trigger"
      className={cn(
        `notchset-focus`,
        "group/trigger flex h-10 w-[200px] cursor-pointer items-center gap-[9px] border border-solid border-foreground bg-background ps-[14px] pe-2.5 font-mono text-[12px] font-medium tracking-[0.07em] text-foreground uppercase transition-[background-color,translate] duration-[120ms,160ms] ease-[linear,cubic-bezier(.34,1.5,.5,1)] hover:bg-accent active:translate-y-px data-[state=open]:bg-accent pointer-coarse:h-11",
        className,
      )}
      {...props}
    >
      <span className="whitespace-nowrap">{label}</span>
      {kbd && <span className="ms-auto flex h-5 items-center border border-solid border-[var(--notchset-rule,var(--border))] px-[5px] text-[11px] font-normal text-muted-foreground">{kbd}</span>}
      <svg aria-hidden width="12" height="12" viewBox="0 0 12 12" className={cn("flex-none transition-transform duration-[320ms] ease-[cubic-bezier(.34,1.5,.5,1)] group-data-[state=open]/trigger:rotate-180", !kbd && "ms-auto")}>
        <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
      </svg>
    </MenuPrimitive.Trigger>
  );
}

type PortalTarget = { container?: React.ComponentProps<typeof MenuPrimitive.Portal>["container"] };

function DropdownMenuContent({ align = "start", side = "bottom", sideOffset = 9, collisionPadding = 8, container, className, children, ...props }: React.ComponentProps<typeof MenuPrimitive.Content> & PortalTarget) {
  const scoped = useNotchsetPortal();
  return (
    <MenuPrimitive.Portal container={container ?? scoped}>
      <MenuPrimitive.Content
        {...NOTCHSET_ROOT}
        data-slot="dropdown-menu-content"
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(menuContentClass, "w-72 max-w-[calc(100vw-2rem)]", className)}
        {...props}
      >
        {/* asChild: the caller's element is the content (Slot takes one child), so no decorations. */}
        {props.asChild ? (
          children
        ) : (
          <>
            <MenuLeader />
            <div className="min-h-0 overflow-hidden">
              <MenuBody className="pt-1 pb-1.5">{children}</MenuBody>
            </div>
          </>
        )}
      </MenuPrimitive.Content>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuHeader(props: React.ComponentProps<typeof MenuHeader>) {
  return <MenuHeader {...props} />;
}

function DropdownMenuGroup(props: React.ComponentProps<typeof MenuPrimitive.Group>) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuLabel({ className, inset, ...props }: React.ComponentProps<typeof MenuPrimitive.Label> & { inset?: boolean }) {
  return <MenuPrimitive.Label data-slot="dropdown-menu-label" data-inset={inset} className={cn(menuLabelClass, className)} {...props} />;
}

function DropdownMenuItem({ className, inset, variant = "default", asChild, children, onSelect, ...props }: React.ComponentProps<typeof MenuPrimitive.Item> & { inset?: boolean; variant?: "default" | "destructive" }) {
  return (
    <MenuPrimitive.Item
      {...OWN_SOUND}
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      asChild={asChild}
      className={cn(menuItemClass, className)}
      onSelect={(e) => {
        onSelect?.(e);
        if (!e.defaultPrevented) playCue(e.currentTarget as Element, "tap");
      }}
      {...props}
    >
      {decorate(asChild, children, <MenuFocusDot />)}
    </MenuPrimitive.Item>
  );
}

/** Hold to delete, as a row: hold for `holdMs` (pointer, Enter or Space) and a signal bar fills it. */
function DropdownMenuHoldItem({
  holdMs = 1200,
  onConfirm,
  labels,
  shortcut,
  className,
  children,
  disabled,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  onKeyDown,
  onKeyUp,
  onBlur,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.Item>, "children" | "onSelect" | "asChild"> & { holdMs?: number; onConfirm?: () => void; labels?: Partial<HoldLabels>; shortcut?: React.ReactNode; children: string }) {
  const { phase, progress, handlers } = useMenuHold({ holdMs, onConfirm, disabled, theirs: { onPointerDown, onPointerUp, onPointerCancel, onLostPointerCapture, onKeyDown, onKeyUp, onBlur } });
  return (
    <MenuPrimitive.Item
      {...OWN_SOUND}
      {...props}
      {...handlers}
      disabled={disabled}
      data-slot="dropdown-menu-hold-item"
      data-variant="destructive"
      data-hold={phase}
      aria-label={`${children}. Press and hold for ${(holdMs / 1000).toFixed(1)} seconds`}
      // A press is a hold, not a selection: the menu stays open.
      onSelect={(e) => e.preventDefault()}
      className={cn(menuItemClass, "touch-none", className)}
    >
      <MenuHoldFace phase={phase} progress={progress} labels={{ holding: "KEEP HOLDING", done: "DONE", ...labels }} shortcut={shortcut}>
        {children}
      </MenuHoldFace>
    </MenuPrimitive.Item>
  );
}

function DropdownMenuSub(props: React.ComponentProps<typeof MenuPrimitive.Sub>) {
  return <MenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({ className, inset, children, ...props }: React.ComponentProps<typeof MenuPrimitive.SubTrigger> & { inset?: boolean }) {
  return (
    <MenuPrimitive.SubTrigger {...OWN_SOUND} data-slot="dropdown-menu-sub-trigger" data-inset={inset} className={cn(menuItemClass, className)} {...props}>
      {decorate(props.asChild, children, <MenuFocusDot />, <MenuChevron />)}
    </MenuPrimitive.SubTrigger>
  );
}

function DropdownMenuSubContent({ className, children, sideOffset = 10, alignOffset = -5, collisionPadding = 8, container, ...props }: React.ComponentProps<typeof MenuPrimitive.SubContent> & PortalTarget) {
  const scoped = useNotchsetPortal();
  return (
    <MenuPrimitive.Portal container={container ?? scoped}>
      <MenuPrimitive.SubContent {...NOTCHSET_ROOT} data-slot="dropdown-menu-sub-content" sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding} className={cn(menuSubContentClass, className)} {...props}>
        {props.asChild ? (
          children
        ) : (
          <>
            <MenuLeader kind="sub" />
            <div className="min-w-0 overflow-hidden">
              <MenuBody className="w-[198px] py-1">{children}</MenuBody>
            </div>
          </>
        )}
      </MenuPrimitive.SubContent>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuCheckboxItem({ className, children, inset, onCheckedChange, ...props }: React.ComponentProps<typeof MenuPrimitive.CheckboxItem> & { inset?: boolean }) {
  return (
    <MenuPrimitive.CheckboxItem
      {...OWN_SOUND}
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      onCheckedChange={(next) => {
        onCheckedChange?.(next);
        playCue(document.activeElement, "tick");
      }}
      className={cn(menuItemClass, className)}
      {...props}
    >
      {decorate(
        props.asChild,
        children,
        <MenuSlot>
          <MenuCheck />
        </MenuSlot>,
      )}
    </MenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({ onValueChange, ...props }: React.ComponentProps<typeof MenuPrimitive.RadioGroup>) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      onValueChange={(value) => {
        onValueChange?.(value);
        playCue(document.activeElement, "tick");
      }}
      {...props}
    />
  );
}

function DropdownMenuRadioItem({ className, children, inset, ...props }: React.ComponentProps<typeof MenuPrimitive.RadioItem> & { inset?: boolean }) {
  return (
    <MenuPrimitive.RadioItem {...OWN_SOUND} data-slot="dropdown-menu-radio-item" data-inset={inset} className={cn(menuItemClass, className)} {...props}>
      {decorate(
        props.asChild,
        children,
        <MenuSlot>
          <MenuRadio />
        </MenuSlot>,
      )}
    </MenuPrimitive.RadioItem>
  );
}

function DropdownMenuSeparator({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn(menuSeparatorClass, className)} {...props} />;
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="dropdown-menu-shortcut" className={cn(menuShortcutClass, className)} {...props} />;
}

/** A muted reading at the end of a row (a current value, a cost, a reason it is disabled). */
function DropdownMenuMeta({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="dropdown-menu-meta" className={cn("ms-auto font-mono text-[10px] font-normal tracking-[0.06em] whitespace-nowrap text-muted-foreground group-data-[highlighted]/item:text-foreground", className)} {...props} />;
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuHeader,
  DropdownMenuHoldItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuMeta,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
