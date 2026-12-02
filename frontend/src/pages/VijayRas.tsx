import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { formatPaise, inputToPaise, paiseToInput } from "../money";
import { Button, Card, ErrorText, Input, useAction } from "../ui";

interface Line { name: string; qty: number; price_paise: number | null; amount_paise: number }
interface Month {
  month: string; days: { date: string; in: { name: string; qty: number }[]; out: { name: string; qty: number }[] }[];
  in: Line[]; out: Line[]; in_paise: number; out_paise: number; net_paise: number; in_unpriced: string[]; out_unpriced: string[];
  settled: { in_paise: number; out_paise: number; net_paise: number; note: string | null; settled_at: string; changed: boolean } | null;
}
const thisMonth = () => new Date().toISOString().slice(0, 7);
const monthName = (m: string) => new Date(m + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });
const shift = (m: string, by: number) => { const d = new Date(m + "-01T00:00:00"); d.setMonth(d.getMonth() + by); return d.toISOString().slice(0, 7); };
const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });

/** Money › Vijay Ras: what came in from Vijay Ras Bhandar and went out to Vijay Ras this month (from saved daily
 *  sheets), priced with rates you set once, the net amount, and settling the month. */
export default function VijayRas() {
  const [month, setMonth] = useState(thisMonth());
  const [m, setM] = useState<Month | null>(null);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => {
    api<Month>(`/vijay-ras?month=${month}`).then((x) => {
      setM(x); setErr(null);
      const r: Record<string, string> = {};
      for (const side of ["in", "out"] as const) for (const l of x[side]) r[`${side}:${l.name}`] = l.price_paise != null ? paiseToInput(l.price_paise) : "";
      setRates(r);
    }).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load"));
  }, [month]);
  useEffect(load, [load]);

  const saveRates = () => run(async () => {
    for (const side of ["in", "out"] as const) {
      const prices: Record<string, number> = {};
      for (const l of m![side]) { const v = rates[`${side}:${l.name}`]; if (v !== "" && v != null) prices[l.name] = inputToPaise(v) ?? 0; }
      if (Object.keys(prices).length) await api("/vijay-ras/prices", { method: "PUT", body: { side, prices } });
    }
    load();
  });
  const settle = () => run(async () => { setM(await api<Month>("/vijay-ras/settle", { body: { month, note: note || null } })); });
  const reopen = () => run(async () => { await api(`/vijay-ras/settle/${month}`, { method: "DELETE" }); load(); });
  const dirty = m ? (["in", "out"] as const).some((side) => m[side].some((l) => (rates[`${side}:${l.name}`] || "") !== (l.price_paise != null ? paiseToInput(l.price_paise) : ""))) : false;

  const table = (side: "in" | "out", title: string) => (
    <Card title={title}>
      {!m || m[side].length === 0 ? <p className="muted small">Nothing on the saved sheets this month.</p> : (
        <table className="table">
          <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Rate (₹)</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {m[side].map((l) => (
              <tr key={l.name}>
                <td>{l.name}</td>
                <td className="num">{l.qty}</td>
                <td className="num"><Input inputMode="decimal" className="num" style={{ maxWidth: 110 }} value={rates[`${side}:${l.name}`] ?? ""} placeholder="Rate"
                  onChange={(e) => setRates({ ...rates, [`${side}:${l.name}`]: e.target.value })} aria-label={`Rate for ${l.name}`} /></td>
                <td className="num">{l.price_paise != null ? formatPaise(l.amount_paise) : "—"}</td>
              </tr>))}
            <tr className="total"><td><strong>Total</strong></td><td /><td /><td className="num"><strong>{formatPaise(m[`${side}_paise`])}</strong></td></tr>
          </tbody>
        </table>
      )}
    </Card>
  );

  return (
    <div className="stack">
      <h1>Vijay Ras</h1>
      <div className="row wrap">
        <Button variant="ghost" onClick={() => setMonth(shift(month, -1))} aria-label="Previous month">‹</Button>
        <Input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" style={{ maxWidth: 190 }} />
        <Button variant="ghost" disabled={month >= thisMonth()} onClick={() => setMonth(shift(month, 1))} aria-label="Next month">›</Button>
      </div>
      <ErrorText error={err || error} />
      {m && (
        <div className="stats">
          <div className="stat"><span>In from Vijay Ras Bhandar</span><strong>{formatPaise(m.in_paise)}</strong></div>
          <div className="stat"><span>Out to Vijay Ras</span><strong>{formatPaise(m.out_paise)}</strong></div>
          <div className="stat"><span>{m.net_paise >= 0 ? "We pay them" : "They pay us"}</span><strong>{formatPaise(Math.abs(m.net_paise))}</strong></div>
        </div>
      )}
      {table("in", "In from Vijay Ras Bhandar")}
      {table("out", "Out to Vijay Ras")}
      {m && (m.in.length > 0 || m.out.length > 0) && (
        <Card title={`Settle ${monthName(month)}`}>
          {dirty && <Button disabled={busy} onClick={saveRates}>Save rates</Button>}
          {!dirty && (m.in_unpriced.length + m.out_unpriced.length > 0) && <p className="small warn-text">Put a rate on {[...m.in_unpriced, ...m.out_unpriced].join(", ")}, then save the rates. They're remembered for next month.</p>}
          {m.settled ? (
            <div className="stack">
              <p>Settled on {new Date(m.settled.settled_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}: {m.settled.net_paise >= 0 ? "we paid" : "they paid"} <strong>{formatPaise(Math.abs(m.settled.net_paise))}</strong>{m.settled.note ? ` · ${m.settled.note}` : ""}.</p>
              {m.settled.changed && <p className="small warn-text">⚠ The sheets or rates changed after settling: the month now comes to {formatPaise(Math.abs(m.net_paise))}. Settle again to update it.</p>}
              <div className="row">{m.settled.changed && <Button disabled={busy} onClick={settle}>Settle again</Button>}<Button variant="ghost" disabled={busy} onClick={reopen}>Reopen month</Button></div>
            </div>
          ) : !dirty && m.in_unpriced.length + m.out_unpriced.length === 0 && (
            <div className="row wrap">
              <Input placeholder="Note, e.g. paid in cash" value={note} onChange={(e) => setNote(e.target.value)} style={{ maxWidth: 280 }} />
              <Button disabled={busy} onClick={settle}>Mark {monthName(month).split(" ")[0]} settled</Button>
            </div>
          )}
        </Card>
      )}
      {m && m.days.length > 0 && (
        <Card title="Day by day">
          <table className="table">
            <thead><tr><th>Date</th><th>In</th><th>Out</th></tr></thead>
            <tbody>{m.days.map((d) => (
              <tr key={d.date}><td>{day(d.date)}</td><td>{d.in.map((x) => `${x.name} ${x.qty}`).join(", ") || "—"}</td><td>{d.out.map((x) => `${x.name} ${x.qty}`).join(", ") || "—"}</td></tr>
            ))}</tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
