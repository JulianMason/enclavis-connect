import { Toaster as Sonner, type ToasterProps } from "sonner";

import { useResolvedTheme } from "./theme";

/* The shadcn Sonner: the toaster in shadcn's composition, dressed by the app's
   own tokens in spine.css, glass like the sheets. It follows the window's
   resolved theme, so a toast is never light on a dark window. */
export function Toaster(props: ToasterProps) {
  const theme = useResolvedTheme();
  return (
    <Sonner
      theme={theme === "dark" ? "dark" : "light"}
      className="toaster"
      position="bottom-right"
      toastOptions={{ classNames: { toast: "toast", title: "toast-title", actionButton: "pill toast-act" } }}
      {...props}
    />
  );
}
