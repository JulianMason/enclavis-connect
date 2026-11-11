import { useEffect, useState } from "react";

import { MIN } from "./geometry";
import type { Box } from "./geometry";

/* How big the window actually is.

   Every position in this app is a real pixel, because the liquid engine works
   on measured rectangles and tweens between them: it cannot morph a percentage.
   That does not have to mean a fixed window. It means the numbers are worked
   out once from the size the window really is, and everything reads them from
   here.

   Below the minimum nothing shrinks. Five circles, their marks and their action
   labels have a size under which they stop being readable, and a scrollbar is a
   better answer than an unreadable screen. */
export function useBox(): Box {
  const [box, setBox] = useState<Box>(() => measure());
  useEffect(() => {
    const on = () => setBox((was) => {
      const now = measure();
      return was.w === now.w && was.h === now.h ? was : now;
    });
    window.addEventListener("resize", on);
    /* The theme bar and the scrollbar both change the room available without
       the window changing size, so the element is watched rather than the
       window alone. */
    const stage = document.querySelector(".stage");
    const watch = stage ? new ResizeObserver(on) : null;
    if (stage && watch) watch.observe(stage);
    on();
    return () => { window.removeEventListener("resize", on); watch?.disconnect(); };
  }, []);
  return box;
}

function measure(): Box {
  const stage = document.querySelector(".stage");
  const rect = stage?.getBoundingClientRect();
  const style = stage ? getComputedStyle(stage) : null;
  const padX = style ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 0;
  const padY = style ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : 0;
  return {
    w: Math.max(MIN.w, Math.round((rect?.width ?? MIN.w) - padX)),
    h: Math.max(MIN.h, Math.round((rect?.height ?? MIN.h) - padY)),
  };
}
