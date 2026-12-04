import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import type { ComponentProps } from "react";

import { ICONS } from "./icons";

/* The shadcn DropdownMenu: the Radix primitive in shadcn's composition, dressed
   by the app's own tokens in spine.css, like the Select beside it. Radix
   carries the menu roles, arrow keys, type to find, focus return and the
   dismissal. The manage menus and the saved workspaces use it; the corner
   menu is the column of pills in the goo, with keys of its own. */
export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;

const join = (...names: (string | undefined | false)[]) => names.filter(Boolean).join(" ");

export function MenuContent({ className, sideOffset = 6, ...props }: ComponentProps<typeof MenuPrimitive.Content>) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content className={join("menu-list", className)} sideOffset={sideOffset} collisionPadding={8} {...props} />
    </MenuPrimitive.Portal>
  );
}

export function MenuItem({ className, danger, out, ...props }: ComponentProps<typeof MenuPrimitive.Item> & { danger?: boolean; out?: boolean }) {
  return <MenuPrimitive.Item className={join("menu-item", danger && "bad", out && "out", className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator className={join("menu-sep", className)} {...props} />;
}

export const MenuRadioGroup = MenuPrimitive.RadioGroup;

export function MenuRadioItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem className={join("menu-item", className)} {...props}>
      {children}
      <MenuPrimitive.ItemIndicator className="menu-tick">{ICONS.done}</MenuPrimitive.ItemIndicator>
    </MenuPrimitive.RadioItem>
  );
}

export function MenuCheckboxItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
  return (
    <MenuPrimitive.CheckboxItem className={join("menu-item", className)} {...props}>
      {children}
      <MenuPrimitive.ItemIndicator className="menu-tick">{ICONS.done}</MenuPrimitive.ItemIndicator>
    </MenuPrimitive.CheckboxItem>
  );
}
