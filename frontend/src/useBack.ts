import { useEffect, useRef } from "react";

/** A view opened inside a page (an outlet being edited, one supplier's account, a sheet) gets its own step in the
 *  back history: the phone's Back button, or the app's ‹ Back, closes it and returns to the list, instead of leaving
 *  the page for Home. Closing it any other way removes that step again. */
export function useBack(open: boolean, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const mark = Math.random().toString(36).slice(2);
    window.history.pushState({ ...(window.history.state || {}), wiseSub: mark }, "");
    let popped = false;
    const onPop = () => { popped = true; closeRef.current(); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (!popped && window.history.state?.wiseSub === mark) window.history.back();
    };
  }, [open]);
}
