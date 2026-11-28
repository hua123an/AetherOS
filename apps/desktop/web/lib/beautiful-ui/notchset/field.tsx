"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { inputClass, textareaClass } from "@/lib/beautiful-ui/notchset/field-classes";
import { FlipText, motionOff, Node, OWN_SOUND, NOTCHSET_ROOT, useComposedRefs, type NodeState } from "@/lib/beautiful-ui/notchset/instrument";

/*
 * Notchset fields, shared by both builds. The bare Input and Textarea classes (shadcn's shape: one
 * element, className on it) draw the field's focus as a 2px ink trace along the bottom edge, from
 * the left, with a signal caret and a signal-tint selection; never a ring. InputField and
 * TextareaField are the full instruments: a label row with a node, the field, and a live helper
 * (plus a counter and clear key, or an auto-growing box with a token meter).
 */

/** The label row: a mono label, then a reading (counter, meta) and the node on the right. */
function FieldHead({ htmlFor, label, reading, node }: { htmlFor: string; label: React.ReactNode; reading?: React.ReactNode; node: NodeState }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 gap-y-1">
      <label htmlFor={htmlFor} className="font-mono text-[11px] font-medium tracking-[0.1em] whitespace-nowrap text-foreground uppercase">
        {label}
      </label>
      <span className="flex items-center gap-2 font-mono text-[10px] tracking-[0.06em] whitespace-nowrap text-muted-foreground tabular-nums">
        {reading}
        <Node state={node} />
      </span>
    </div>
  );
}

/** The 2px trace under a composite field's box (it spans the border, -1px each side). */
function FieldTrace({ on, invalid }: { on: boolean; invalid?: boolean }) {
  return (
    <span
      aria-hidden
      data-slot="field-trace"
      className={cn("pointer-events-none absolute -right-px -bottom-px -left-px h-[2px] origin-left", invalid ? "bg-[var(--notchset-signal,var(--destructive))]" : "bg-foreground")}
      style={{ transform: `scaleX(${on ? 1 : 0})`, transition: on ? "transform 300ms var(--notchset-ease-travel)" : "transform 200ms var(--notchset-ease-travel)" }}
    />
  );
}

function useControllable(value: string | undefined, defaultValue: string | undefined, onValueChange?: (v: string) => void) {
  const [own, setOwn] = React.useState(defaultValue ?? "");
  const current = value ?? own;
  const set = (next: string) => {
    setOwn(next);
    onValueChange?.(next);
  };
  return [current, set] as const;
}

// ---------------------------------------------------------------------------------------------
// InputField
// ---------------------------------------------------------------------------------------------

export type InputFieldProps = Omit<React.ComponentProps<"input">, "value" | "defaultValue" | "prefix"> & {
  label: React.ReactNode;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** A fixed prefix before the value (e.g. "@"). */
  prefix?: React.ReactNode;
  /** Return an error to show, or null when the value is fine. Checked on every change. */
  validate?: (value: string) => string | null;
  /** A live reading of a valid value (e.g. the path it becomes). */
  preview?: (value: string) => string;
  /** The helper line while empty (and the reason while disabled). */
  helper?: string;
  /** The clear key, shown once there is a value. Default true. */
  clearable?: boolean;
  /** The counter ("08/32"), when maxLength is set. Default true. */
  counter?: boolean;
  clearLabel?: string;
};

function InputField({
  label,
  value: valueProp,
  defaultValue,
  onValueChange,
  prefix,
  validate,
  preview,
  helper = "",
  clearable = true,
  counter = true,
  clearLabel = "Clear",
  maxLength,
  disabled,
  className,
  id: idProp,
  onChange,
  onFocus,
  onBlur,
  onKeyDown,
  ref,
  ...props
}: InputFieldProps) {
  const auto = React.useId();
  const id = idProp ?? `${auto}-input`;
  const helperId = `${auto}-helper`;
  const [value, setValue] = useControllable(valueProp, defaultValue, onValueChange);
  const [focused, setFocused] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  // The caller's ref and ours both get the input.
  const setInputRef = useComposedRefs(ref, inputRef);
  // Validate every value, empty too (a required field reports when cleared); an aria-invalid from
  // the caller (a server or form-library error) also counts.
  const error = validate ? validate(value) : null;
  const invalid = Boolean(error) || props["aria-invalid"] === true || props["aria-invalid"] === "true";
  const node: NodeState = disabled ? "off" : invalid ? "signal" : focused || (value && !invalid && validate) ? "on" : "off";
  const helpText = error ?? (value && preview && !disabled ? preview(value) : helper);
  const helpTone = invalid ? "text-[var(--notchset-signal-text,var(--destructive))]" : value && preview ? "text-foreground" : "text-muted-foreground";
  // A read-only field shows its value but can't be cleared.
  const canClear = clearable && !disabled && !props.readOnly;
  const showClear = canClear && value.length > 0;
  const change = (next: string) => setValue(maxLength ? next.slice(0, maxLength) : next);
  // Clearing goes through the input like typing does: the native value setter plus an input event,
  // so your onChange and onValueChange both hear it (one mutation path, not two).
  const clear = () => {
    const el = inputRef.current;
    if (!el || !canClear) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  return (
    <div {...NOTCHSET_ROOT} data-slot="input-field-root" className={cn("flex w-full flex-col gap-[9px]", className)}>
      <FieldHead htmlFor={id} label={label} node={node} reading={counter && maxLength ? `${String(value.length).padStart(2, "0")}/${maxLength}` : undefined} />
      <div
        data-slot="input-field"
        data-invalid={invalid || undefined}
        data-disabled={disabled || undefined}
        className={cn(
          "relative flex h-10 items-center border border-solid bg-background transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade) pointer-coarse:h-11",
          invalid ? "border-[var(--notchset-signal-text,var(--destructive))]" : focused ? "border-foreground" : "border-[var(--notchset-control-edge,var(--input))] hover:border-foreground",
          disabled && "border-[var(--notchset-rule,var(--border))] opacity-40",
        )}
      >
        {prefix && (
          <span aria-hidden className="ps-3 font-mono text-[12px] whitespace-nowrap text-muted-foreground">
            {prefix}
          </span>
        )}
        <input
          {...props}
          ref={setInputRef}
          id={id}
          data-slot="input"
          value={value}
          maxLength={maxLength}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={[helperId, props["aria-describedby"]].filter(Boolean).join(" ")}
          onChange={(e) => {
            onChange?.(e);
            change(e.target.value);
          }}
          onFocus={(e) => {
            onFocus?.(e);
            setFocused(true);
          }}
          onBlur={(e) => {
            onBlur?.(e);
            setFocused(false);
          }}
          onKeyDown={(e) => {
            onKeyDown?.(e);
            if (!e.defaultPrevented && e.key === "Escape" && showClear) {
              e.preventDefault();
              clear();
            }
          }}
          className={cn(
            "h-[38px] min-w-0 flex-1 border-0 bg-transparent pe-2 font-mono text-[13px] tracking-[0.01em] text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed",
            "caret-[var(--notchset-signal,var(--destructive))] selection:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_18%,transparent))]",
            prefix ? "ps-1" : "ps-3",
          )}
        />
        {/* Mounted only while it can act: a read-only or disabled field offers no clear to anyone. */}
        {canClear && (
          <button {...OWN_SOUND}
            type="button"
            tabIndex={-1}
            aria-label={clearLabel}
            aria-hidden={!showClear || undefined}
            data-slot="input-clear"
            onClick={() => {
              clear();
              inputRef.current?.focus();
            }}
            className={cn(
              `notchset-focus`,
              "me-1.5 flex size-7 flex-none cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-muted-foreground transition-[opacity,scale] duration-[120ms,220ms] ease-[linear,cubic-bezier(.34,1.6,.5,1)] [--notchset-focus-inset:-3px] hover:text-foreground",
              showClear ? "scale-100 opacity-100" : "pointer-events-none scale-[.6] opacity-0",
            )}
          >
            <svg aria-hidden width="10" height="10" viewBox="0 0 10 10">
              <path d="M1.5 1.5 L8.5 8.5 M8.5 1.5 L1.5 8.5" stroke="currentColor" strokeWidth="1.3" />
            </svg>
          </button>
        )}
        <FieldTrace on={focused || invalid} invalid={invalid} />
      </div>
      <div id={helperId} aria-live="polite" data-slot="input-helper" className={cn("font-mono text-[11px] leading-[1.4] tracking-[0.04em] [overflow-wrap:anywhere]", helpTone)}>
        {helpText && <FlipText className="!whitespace-normal">{helpText}</FlipText>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// TextareaField
// ---------------------------------------------------------------------------------------------

export type TextareaFieldProps = Omit<React.ComponentProps<"textarea">, "value" | "defaultValue"> & {
  label: React.ReactNode;
  /** A reading on the label row's right (e.g. "PLANNER V14"). */
  meta?: React.ReactNode;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Auto-grow bounds (px). Default 96 and 220; past the maximum it scrolls. */
  minHeight?: number;
  maxHeight?: number;
  /** The token meter. Default 2000; estimate is ceil(chars / 4) unless you pass estimateTokens. */
  tokenLimit?: number;
  estimateTokens?: (text: string) => number;
  /** Cost per token (USD), shown per run on the right; omit to hide it. */
  costPerToken?: number;
  helper?: string;
  /** The helper while focused. */
  focusHelper?: string;
  tokensLabel?: string;
};

const DOTS = 24;
const fmt = new Intl.NumberFormat("en-US");

function TextareaField({
  label,
  meta,
  value: valueProp,
  defaultValue,
  onValueChange,
  minHeight = 96,
  maxHeight = 220,
  tokenLimit = 2000,
  estimateTokens = (t) => Math.ceil(t.length / 4),
  costPerToken,
  helper = "",
  focusHelper,
  tokensLabel = "TOKENS",
  disabled,
  className,
  id: idProp,
  onChange,
  onFocus,
  onBlur,
  ref: refProp,
  ...props
}: TextareaFieldProps) {
  const auto = React.useId();
  const id = idProp ?? `${auto}-textarea`;
  const footId = `${auto}-meter`;
  const [value, setValue] = useControllable(valueProp, defaultValue, onValueChange);
  const [focused, setFocused] = React.useState(false);
  const ref = React.useRef<HTMLTextAreaElement>(null);
  const setRef = useComposedRefs(refProp, ref);

  // Auto-grow: measure the content, then animate the box between the bounds (no React state).
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = el.offsetHeight;
    el.style.transition = "none";
    el.style.height = "0px";
    const content = el.scrollHeight;
    const to = Math.max(minHeight, Math.min(maxHeight, content));
    el.style.height = `${from || to}px`;
    el.style.overflowY = content > maxHeight ? "auto" : "hidden";
    void el.offsetHeight;
    el.style.transition = motionOff(el) ? "none" : "height 200ms cubic-bezier(.16,1,.3,1)";
    el.style.height = `${to}px`;
  }, [value, minHeight, maxHeight]);

  const tokens = estimateTokens(value);
  const lit = Math.min(DOTS, Math.round((tokens / Math.max(1, tokenLimit)) * DOTS));
  const near = tokens > tokenLimit * 0.9;
  const helpText = focused && focusHelper ? focusHelper : helper;

  return (
    <div {...NOTCHSET_ROOT} data-slot="textarea-field-root" className={cn("flex w-full flex-col gap-[9px]", className)}>
      <FieldHead htmlFor={id} label={label} node={disabled ? "off" : focused ? "on" : "off"} reading={meta} />
      <div
        data-slot="textarea-field"
        className={cn(
          "relative border border-solid bg-background transition-[border-color] duration-(--notchset-fade) ease-(--notchset-ease-fade)",
          focused ? "border-foreground" : "border-[var(--notchset-control-edge,var(--input))] hover:border-foreground",
          disabled && "border-[var(--notchset-rule,var(--border))] opacity-40",
        )}
      >
        <textarea
          {...props}
          ref={setRef}
          id={id}
          data-slot="textarea"
          value={value}
          disabled={disabled}
          aria-describedby={[footId, props["aria-describedby"]].filter(Boolean).join(" ")}
          onChange={(e) => {
            onChange?.(e);
            setValue(e.target.value);
          }}
          onFocus={(e) => {
            onFocus?.(e);
            setFocused(true);
          }}
          onBlur={(e) => {
            onBlur?.(e);
            setFocused(false);
          }}
          style={{ height: minHeight, ...props.style }}
          className={cn(
            "block w-full resize-none border-0 bg-transparent px-3 pt-[11px] pb-1.5 font-sans text-sm leading-[1.5] text-foreground outline-none [scrollbar-width:none] placeholder:text-muted-foreground disabled:cursor-not-allowed [&::-webkit-scrollbar]:hidden",
            "caret-[var(--notchset-signal,var(--destructive))] selection:bg-[var(--notchset-tint,color-mix(in_oklab,var(--destructive)_18%,transparent))]",
          )}
        />
        <div
          id={footId}
          data-slot="textarea-footer"
          className="flex min-h-[30px] flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-solid border-[var(--notchset-rule,var(--border))] py-1.5 pe-2 ps-3 font-mono text-[10px] tracking-[0.06em] whitespace-nowrap text-muted-foreground tabular-nums"
        >
          <svg aria-hidden width="94" height="6" viewBox="0 0 94 6" className="flex-none overflow-visible">
            {Array.from({ length: DOTS }, (_, i) => (
              <circle
                key={i}
                cx={2 + i * 3.9}
                cy="3"
                fill={i < lit ? "var(--foreground)" : "var(--notchset-rule, var(--border))"}
                style={{ r: i < lit ? "1.6px" : "1.1px", transition: "r 260ms var(--notchset-ease-bloom), fill 120ms linear" }}
              />
            ))}
          </svg>
          <span className={near ? "text-[var(--notchset-signal-text,var(--destructive))]" : undefined}>
            ≈{fmt.format(tokens)} / {fmt.format(tokenLimit)} {tokensLabel}
          </span>
          {costPerToken !== undefined && <span className="ms-auto">${(tokens * costPerToken).toFixed(5)} / RUN</span>}
          <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className={cn("flex-none", costPerToken === undefined && "ms-auto")}>
            {[
              [8.5, 1.5],
              [5, 5],
              [8.5, 5],
              [1.5, 8.5],
              [5, 8.5],
              [8.5, 8.5],
            ].map(([x, y]) => (
              <circle key={`${x}-${y}`} cx={x} cy={y} r="1" fill="var(--notchset-control-edge, var(--input))" />
            ))}
          </svg>
        </div>
        <FieldTrace on={focused} />
      </div>
      {helpText && (
        <span data-slot="textarea-helper" className="font-mono text-[11px] tracking-[0.04em] text-muted-foreground">
          <FlipText className="!whitespace-normal">{helpText}</FlipText>
        </span>
      )}
    </div>
  );
}

export { InputField, TextareaField, inputClass, textareaClass };
