import * as SwitchPrimitive from "@radix-ui/react-switch";
import type { ComponentProps } from "react";

/* The shadcn Switch: the Radix primitive in shadcn's composition, dressed by
   the app's own tokens in spine.css. Radix carries the switch role, the
   checked state and the keyboard. */
export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root className={["switch", className].filter(Boolean).join(" ")} {...props}>
      <SwitchPrimitive.Thumb className="switch-thumb" />
    </SwitchPrimitive.Root>
  );
}
