import * as SelectPrimitive from "@radix-ui/react-select";
import type { ComponentProps } from "react";

import { ICONS } from "./icons";

/* The shadcn Select: the Radix primitive in shadcn's composition, dressed by
   the app's own tokens in spine.css rather than utility classes. Radix carries
   the combobox and listbox roles, arrow keys, type to find and focus return. */
export const Select = SelectPrimitive.Root;
export const SelectValue = SelectPrimitive.Value;

const join = (...names: (string | undefined)[]) => names.filter(Boolean).join(" ");

export function SelectTrigger({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger className={join("sel", className)} {...props}>
      {children}
      <SelectPrimitive.Icon className="sel-icon">{ICONS.down}</SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content className={join("sel-list", className)} position="popper" sideOffset={4} {...props}>
        <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item className={join("sel-item", className)} {...props}>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}
