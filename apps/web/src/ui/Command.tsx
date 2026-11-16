import { DialogTitle } from "@radix-ui/react-dialog";
import { Command as CommandPrimitive } from "cmdk";
import type { ComponentProps } from "react";

/* The shadcn Command: cmdk in shadcn's composition, dressed by the app's own
   tokens in spine.css. cmdk carries the list roles, the arrow keys and Enter;
   its dialog is the Radix one, so focus is trapped and returned and Escape
   closes it. */
const join = (...names: (string | undefined | false)[]) => names.filter(Boolean).join(" ");

/* The title names the dialog for screen readers and is not drawn: the field says what it is for. */
export function CommandDialog({ title, className, children, ...props }: ComponentProps<typeof CommandPrimitive.Dialog> & { title: string }) {
  return (
    <CommandPrimitive.Dialog overlayClassName="cmd-scrim" contentClassName={join("cmd", className)} {...props}>
      <DialogTitle className="cmd-title">{title}</DialogTitle>
      {children}
    </CommandPrimitive.Dialog>
  );
}

export function CommandInput({ className, ...props }: ComponentProps<typeof CommandPrimitive.Input>) {
  return <CommandPrimitive.Input className={join("cmd-input", className)} {...props} />;
}

export function CommandList({ className, ...props }: ComponentProps<typeof CommandPrimitive.List>) {
  return <CommandPrimitive.List className={join("cmd-list", className)} {...props} />;
}

export function CommandEmpty({ className, ...props }: ComponentProps<typeof CommandPrimitive.Empty>) {
  return <CommandPrimitive.Empty className={join("cmd-empty", className)} {...props} />;
}

export function CommandGroup({ className, ...props }: ComponentProps<typeof CommandPrimitive.Group>) {
  return <CommandPrimitive.Group className={join("cmd-group", className)} {...props} />;
}

export function CommandItem({ className, ...props }: ComponentProps<typeof CommandPrimitive.Item>) {
  return <CommandPrimitive.Item className={join("cmd-item", className)} {...props} />;
}
