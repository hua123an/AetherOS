import type * as React from "react";
import { cn } from "@/lib/utils";
import { InputField } from "@/lib/beautiful-ui/notchset/field";
import { inputClass } from "@/lib/beautiful-ui/notchset/field-classes";
import { NOTCHSET_ROOT } from "@/lib/beautiful-ui/notchset/root";

/*
 * Notchset Input (Radix build). shadcn's Input in Notchset: a 40px mono field whose focus is a 2px ink
 * trace drawn along its bottom edge, with a signal caret and a signal-tint selection; invalid turns
 * the edge and the trace signal. InputField is the full instrument: label, counter, node, prefix,
 * clear key and a live helper that validates as you type.
 */

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return <input {...NOTCHSET_ROOT} type={type} data-slot="input" className={cn(inputClass, className)} {...props} />;
}

export { Input, InputField };
export type { InputFieldProps } from "@/lib/beautiful-ui/notchset/field";
