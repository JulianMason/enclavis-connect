import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import type { ComponentProps } from "react";

/* The shadcn DropdownMenu: the Radix primitive in shadcn's composition, dressed
   by the app's own tokens in spine.css, like the Select beside it. Radix
   carries the menu roles, arrow keys, type to find, focus return and the
   dismissal, so the list is one surface hung on the window and never a scatter
   of pills over the page. */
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

export function MenuLabel({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) {
  return <MenuPrimitive.Label className={join("menu-label", className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator className={join("menu-sep", className)} {...props} />;
}
