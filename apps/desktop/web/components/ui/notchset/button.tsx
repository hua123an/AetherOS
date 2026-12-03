import { ButtonClient, type ButtonProps } from "@/components/ui/notchset/button-client";
import { buttonVariants } from "@/lib/beautiful-ui/notchset/button-variants";

/*
 * Notchset Button (Radix build). Server-safe like shadcn's: buttonVariants() works anywhere, and the
 * interactive part (phases, sound, the plate) lives in button-client.tsx.
 */

function Button(props: ButtonProps) {
  return <ButtonClient {...props} />;
}

export { Button, buttonVariants };
export type { ButtonProps };
