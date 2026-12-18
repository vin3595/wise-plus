import { useMemo } from "react";

/** Manager PIN on a shared counter screen: dots only, and the digits sit in a new order every time the pad
 *  opens, so someone watching the manager's fingers learns nothing. Typing on a keyboard also works. */
export default function PinPad({ value, onChange, length = 6, label = "Manager PIN" }: {
  value: string; onChange: (v: string) => void; length?: number; label?: string;
}) {
  const keys = useMemo(() => {
    const d = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    const r = new Uint32Array(d.length);
    crypto.getRandomValues(r);
    for (let i = d.length - 1; i > 0; i--) { const j = r[i] % (i + 1); [d[i], d[j]] = [d[j], d[i]]; }
    return d;
  }, []);
  const add = (k: string) => { if (value.length < length) onChange(value + k); };
  return (
    <div className="pinpad" role="group" aria-label={label}
      tabIndex={0}
      onKeyDown={(e) => {
        if (/^\d$/.test(e.key)) { e.preventDefault(); add(e.key); }
        else if (e.key === "Backspace") { e.preventDefault(); onChange(value.slice(0, -1)); }
      }}>
      <div className="pinpad-dots" aria-live="polite" aria-label={`${value.length} of ${length} digits entered`}>
        {Array.from({ length }, (_, i) => <span key={i} className={i < value.length ? "on" : ""} />)}
      </div>
      <div className="pinpad-keys">
        {keys.slice(0, 9).map((k) => <button type="button" key={k} onClick={() => add(k)}>{k}</button>)}
        <button type="button" className="pinpad-fn" onClick={() => onChange("")}>Clear</button>
        <button type="button" onClick={() => add(keys[9])}>{keys[9]}</button>
        <button type="button" className="pinpad-fn" aria-label="Delete last digit" onClick={() => onChange(value.slice(0, -1))}>⌫</button>
      </div>
    </div>
  );
}
