import { useEffect, useState } from "react";

/** The app on a phone can stay open in the background for days and keep running the version it started with.
 *  When it comes back on screen (and every 5 minutes), check whether the site has a newer build; if so, offer a
 *  one-tap reload. Never reloads by itself: a cashier may be in the middle of a bill. */
const mine = () => [...document.scripts].map((s) => s.src).find((s) => /\/assets\/index-[^/]+\.js$/.test(s))?.split("/assets/")[1] || null;

export default function UpdateBar() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    const current = mine();
    if (!current) return;
    let busy = false;
    const check = async () => {
      if (busy || document.visibilityState !== "visible" || !navigator.onLine) return;
      busy = true;
      try {
        const html = await (await fetch(`/?_build=${Date.now()}`, { cache: "no-store" })).text();
        const live = html.match(/\/assets\/(index-[^"']+\.js)/)?.[1];
        if (live && live !== current) setReady(true);
      } catch { /* offline: try later */ } finally { busy = false; }
    };
    const t = setInterval(check, 5 * 60 * 1000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    void check();
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", check); window.removeEventListener("focus", check); };
  }, []);
  if (!ready) return null;
  return (
    <button className="update-bar" onClick={() => location.reload()}>
      New version of Ease My Bill ready. <strong>Tap to update</strong>
    </button>
  );
}
