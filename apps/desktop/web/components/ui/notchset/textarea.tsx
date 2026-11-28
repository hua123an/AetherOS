import type * as React from "react";
import { cn } from "@/lib/utils";
import { TextareaField } from "@/lib/beautiful-ui/notchset/field";
import { textareaClass } from "@/lib/beautiful-ui/notchset/field-classes";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/root";

/*
 * Notchset Textarea. shadcn's Textarea in Notchset (it sizes to its content, like shadcn's): Archivo
 * 14/1.5 in a ruled box whose focus is a 2px ink trace along the bottom edge. TextareaField is the
 * full instrument: label and node, an auto-growing box (96–220px, then it scrolls), a 24-dot token
 * meter with an estimate and cost per run, and a helper that changes on focus.
 */

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return <textarea {...NOTCHSET_ROOT} data-slot="textarea" className={cn(textareaClass, className)} {...props} />;
}

export { Textarea, TextareaField };
export type { TextareaFieldProps } from "@/lib/beautiful-ui/notchset/field";
