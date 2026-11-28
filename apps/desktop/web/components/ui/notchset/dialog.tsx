"use client";

/**
 * Dialog (Notchset) v1.0.0 · Beautiful UI
 * Docs: https://beautiful-ui.dev/components/dialog
 * MIT licensed: free to use, change and share.
 */

import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/notchset/button";
import { NOTCHSET_ROOT, OWN_SOUND, playCue, useNotchsetPortal, useComposedRefs } from "@/lib/beautiful-ui/notchset/instrument";
import {
  CloseGlyph,
  DialogCloseContext,
  useConfirmClose,
  useDialogSession,
  DialogCompare,
  DialogKicker,
  dialogCloseClass,
  dialogContentClass,
  dialogDescriptionClass,
  dialogFooterClass,
  dialogHeaderClass,
  dialogOverlayClass,
  dialogTitleClass,
} from "@/lib/beautiful-ui/notchset/dialog";

/*
 * Notchset Dialog (Radix build). shadcn's Dialog, same parts, in Notchset: a scrim that fades,
 * a panel that unrolls from the top and rolls back up, a 32px close key, and a ruled header.
 * Notchset adds DialogKicker, DialogCompare (a before/after table) and DialogConfirm, a key that
 * runs your action (scanner, then a traced check) and closes the dialog when it is done. Focus
 * lands on DialogConfirm (or anything marked data-autofocus), is trapped, and returns to the trigger.
 */

function Dialog({ open: openProp, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const [own, setOwn] = React.useState(defaultOpen);
  const open = openProp ?? own;
  const sessionRef = useDialogSession(open);
  const change = (next: boolean) => {
    sessionRef.current += 1;
    onOpenChange?.(next);
    setOwn(next);
    if (next) playCue(document.activeElement, "tick");
  };
  const ctx = React.useMemo(
    () => ({
      close: () => {
        setOwn(false);
        onOpenChange?.(false);
      },
      session: sessionRef,
    }),
    [onOpenChange, sessionRef],
  );
  return (
    <DialogCloseContext value={ctx}>
      <DialogPrimitive.Root data-slot="dialog" open={open} onOpenChange={change} {...props} />
    </DialogCloseContext>
  );
}

function DialogTrigger(props: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger {...OWN_SOUND} data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ container, ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  const scoped = useNotchsetPortal();
  return <DialogPrimitive.Portal data-slot="dialog-portal" container={container ?? scoped} {...props} />;
}

function DialogClose(props: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close {...OWN_SOUND} data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return <DialogPrimitive.Overlay {...NOTCHSET_ROOT} data-slot="dialog-overlay" className={cn(dialogOverlayClass, className)} {...props} />;
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  closeLabel = "Close",
  container,
  onOpenAutoFocus,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean; closeLabel?: string; container?: React.ComponentProps<typeof DialogPrimitive.Portal>["container"] }) {
  const popup = React.useRef<HTMLDivElement>(null);
  // Your ref and the popup's own (autofocus lookup) both get the element.
  const refs = useComposedRefs<HTMLDivElement>(ref, popup);
  return (
    <DialogPortal container={container}>
      <DialogOverlay />
      <DialogPrimitive.Content
        {...NOTCHSET_ROOT}
        ref={refs}
        data-slot="dialog-content"
        onOpenAutoFocus={(e) => {
          onOpenAutoFocus?.(e);
          const target = popup.current?.querySelector<HTMLElement>("[data-autofocus]");
          if (target && !e.defaultPrevented) {
            e.preventDefault();
            target.focus();
          }
        }}
        className={cn(dialogContentClass, className)}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close {...OWN_SOUND} data-slot="dialog-close" aria-label={closeLabel} className={dialogCloseClass}>
            <CloseGlyph />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn(dialogHeaderClass, className)} {...props} />;
}

/** As shadcn's: `showCloseButton` adds an outline Close key after the footer's own actions. */
function DialogFooter({ className, showCloseButton = false, children, ...props }: React.ComponentProps<"div"> & { showCloseButton?: boolean }) {
  return (
    <div data-slot="dialog-footer" className={cn(dialogFooterClass, className)} {...props}>
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn(dialogTitleClass, className)} {...props} />;
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn(dialogDescriptionClass, className)} {...props} />;
}

/**
 * The confirm key: runs `onConfirm` (return a Promise) with the scanner and `loadingLabel`, traces
 * its check with `successLabel`, then closes the dialog after `closeDelay` (1000ms). Focus lands here.
 */
function DialogConfirm({
  onConfirm,
  loadingLabel = "Working",
  successLabel = "Done",
  closeDelay = 1000,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "onClick"> & { onConfirm?: () => unknown; closeDelay?: number }) {
  const closeAfter = useConfirmClose(closeDelay);
  return (
    <Button
      data-autofocus=""
      size="lg"
      loadingLabel={loadingLabel}
      successLabel={successLabel}
      className="min-w-[132px]"
      onClick={() => {
        const done = Promise.resolve(onConfirm?.());
        closeAfter(done);
        return done;
      }}
      {...props}
    >
      {children}
    </Button>
  );
}

export { Dialog, DialogClose, DialogCompare, DialogConfirm, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogKicker, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger };
