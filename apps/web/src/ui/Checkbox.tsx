import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import type { ComponentProps } from "react";

/* The shadcn Checkbox: the Radix primitive in shadcn's composition, dressed by
   the app's own tokens in spine.css. A native box paints in the system blue,
   whatever the product accent is. */
export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root className={["check", className].filter(Boolean).join(" ")} {...props}>
      <CheckboxPrimitive.Indicator className="check-mark">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.4 L10.2 16.6 L18 8" /></svg>
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
