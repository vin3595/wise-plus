import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatPaise } from "../money";
import { Button, Card, ErrorText, Field, Input, Select, Toggle, useAction } from "../ui";

interface Alert {
  stock_item_id: string; name: string; per: string; date: string; purchase_id: string; supplier: string | null; invoice_no: string | null;
  change_bp: number; price_paise: number; before_paise: number; before_date: string; before_supplier: string | null; extra_paise: number;
}
interface Alerts { settings: { enabled: boolean; inc_bp: number; dec_bp: number }; days: number; increases: Alert[]; decreases: Alert[]; dismissed: Alert[] }
interface Hist {
  id: string; name: string; per: string; last_paise: number | null; lowest_paise: number | null; highest_paise: number | null; average_paise: number | null;
  purchases: { purchase_id: string; date: string; supplier: string | null; invoice_no: string | null; qty_m: number; unit: string; amount_paise: number; price_paise: number }[];
  by_supplier: { supplier: string; times: number; average_paise: number; last_paise: number }[];
}
interface Pair { keep: { id: string; name: string; unit?: string; purchases?: number; bills?: number }; drop: { id: string; name: string; unit?: string; purchases?: number; bills?: number }; score: number }
const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" });
const pctText = (bp: number) => `${bp > 0 ? "+" : ""}${(bp / 100).toFixed(bp % 100 ? 1 : 0)}%`;

/** Stock › Prices: items bought dearer or cheaper than last time, each item's price history, and names that
 *  look like the same item or supplier twice (from Ease My Bill's alerts, item page and merge suggestions). */
export function PricesTab({ items, onChange }: { items: { id: string; name: string; is_active: boolean }[]; onChange: () => void }) {
  const [a, setA] = useState<Alerts | null>(null);
  const [view, setView] = useState<"increases" | "decreases" | "dismissed">("increases");
  const [days, setDays] = useState("90");
  const [item, setItem] = useState("");
  const [hist, setHist] = useState<Hist | null>(null);
  const [pairs, setPairs] = useState<{ items: Pair[]; suppliers: Pair[] } | null>(null);
  const [limits, setLimits] = useState<{ enabled: boolean; inc: string; dec: string } | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => api<Alerts>(`/inventory/prices/alerts?days=${days}`).then((x) => {
    setA(x); setLimits({ enabled: x.settings.enabled, inc: String(x.settings.inc_bp / 100), dec: String(x.settings.dec_bp / 100) });
  }), [days]);
  const loadPairs = useCallback(() => api<{ items: Pair[]; suppliers: Pair[] }>("/inventory/merge-suggestions").then(setPairs).catch(() => setPairs({ items: [], suppliers: [] })), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadPairs(); }, [loadPairs]);
  useEffect(() => { if (item) { setHist(null); api<Hist>(`/inventory/items/${item}/prices`).then(setHist); } else setHist(null); }, [item]);

  const dismiss = (list: Alert[], restore = false) => run(async () => {
    await api("/inventory/prices/alerts/dismiss", { body: { alerts: list.map((x) => [x.purchase_id, x.stock_item_id]), restore } }); load();
  });
  const saveLimits = () => run(async () => {
    await api("/inventory/prices/settings", { method: "PUT", body: { enabled: limits!.enabled, inc_bp: Math.round(Number(limits!.inc) * 100) || 1000, dec_bp: Math.round(Number(limits!.dec) * 100) || 1000 } });
    load();
  });
  const merge = (kind: "items" | "suppliers", p: Pair) => run(async () => {
    await api(`/inventory/${kind}/${p.keep.id}/merge`, { body: { from_id: p.drop.id } }); loadPairs(); onChange();
  });
  const list = a ? a[view] : [];
  const yOf = useMemo(() => {
    const ps = (hist?.purchases || []).map((p) => p.price_paise);
    const lo = Math.min(...ps), hi = Math.max(...ps);
    const pad = Math.max(1, (hi - lo) * 0.15 || hi * 0.1);
    return (v: number) => 36 - ((v - (lo - pad)) / ((hi + pad) - (lo - pad))) * 32;
  }, [hist]);

  return (
    <>
      <Card title="Price changes" actions={<Select value={days} onChange={(e) => setDays(e.target.value)} aria-label="Period" style={{ maxWidth: 160 }}>
        {[["30", "30 days"], ["90", "90 days"], ["180", "6 months"], ["365", "1 year"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>}>
        <div className="pill-tabs" role="tablist">
          {([["increases", "Dearer"], ["decreases", "Cheaper"], ["dismissed", "Dismissed"]] as const).map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={view === k} className={view === k ? "active" : ""} onClick={() => setView(k)}>{l}{a ? ` (${a[k].length})` : ""}</button>))}
        </div>
        {!a ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted small">{view === "increases" ? `Nothing bought more than ${a.settings.inc_bp / 100}% dearer than the time before.` : view === "decreases" ? "No price drops." : "Nothing dismissed."}</p> : (
          <>
            <table className="table stack-sm">
              <thead><tr><th>Item</th><th>Bought</th><th className="num">Price</th><th className="num">Before</th><th className="num">Change</th><th /></tr></thead>
              <tbody>{list.map((x) => (
                <tr key={x.purchase_id + x.stock_item_id}>
                  <td><button type="button" className="link" onClick={() => setItem(x.stock_item_id)}>{x.name}</button></td>
                  <td>{day(x.date)}{x.supplier ? ` · ${x.supplier}` : ""}{x.invoice_no ? ` · ${x.invoice_no}` : ""}</td>
                  <td className="num">{formatPaise(x.price_paise)}/{x.per}</td>
                  <td className="num">{formatPaise(x.before_paise)}/{x.per} <span className="muted small">{day(x.before_date)}</span></td>
                  <td className={`num ${x.change_bp > 0 ? "error" : "ok"}`}><strong>{pctText(x.change_bp)}</strong>{x.change_bp > 0 ? <div className="small muted">{formatPaise(x.extra_paise)} more</div> : null}</td>
                  <td><button className="link" disabled={busy} onClick={() => dismiss([x], view === "dismissed")}>{view === "dismissed" ? "Restore" : "Dismiss"}</button></td>
                </tr>))}</tbody>
            </table>
            {view !== "dismissed" && list.length > 1 && <Button variant="ghost" disabled={busy} onClick={() => dismiss(list)}>Dismiss all {list.length}</Button>}
          </>)}
        {limits && (
          <details>
            <summary className="small">Alert limits</summary>
            <div className="row wrap">
              <Toggle checked={limits.enabled} onChange={(v) => setLimits({ ...limits, enabled: v })} label="Show on the owner's alerts" />
              <Field label="Dearer by at least %"><Input inputMode="decimal" value={limits.inc} onChange={(e) => setLimits({ ...limits, inc: e.target.value })} style={{ maxWidth: 110 }} /></Field>
              <Field label="Cheaper by at least %"><Input inputMode="decimal" value={limits.dec} onChange={(e) => setLimits({ ...limits, dec: e.target.value })} style={{ maxWidth: 110 }} /></Field>
              <Button variant="ghost" disabled={busy} onClick={saveLimits}>Save</Button>
            </div>
          </details>)}
        <ErrorText error={error} />
      </Card>

      <Card title="Price history">
        <Select value={item} onChange={(e) => setItem(e.target.value)} aria-label="Stock item" style={{ maxWidth: 320 }}>
          <option value="">Pick a stock item…</option>
          {items.filter((i) => i.is_active).map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </Select>
        {item && !hist && <p className="muted">Loading…</p>}
        {hist && (hist.purchases.length === 0 ? <p className="muted small">Not bought on a saved bill yet.</p> : (
          <>
            <div className="stats">
              <div className="stat"><span>Last</span><strong>{formatPaise(hist.last_paise || 0)}/{hist.per}</strong></div>
              <div className="stat"><span>Lowest</span><strong>{formatPaise(hist.lowest_paise || 0)}</strong></div>
              <div className="stat"><span>Highest</span><strong>{formatPaise(hist.highest_paise || 0)}</strong></div>
              <div className="stat"><span>Average</span><strong>{formatPaise(hist.average_paise || 0)}</strong></div>
            </div>
            <svg className="price-line" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={`Price of ${hist.name} over time`}>
              <polyline fill="none" strokeWidth="0.8" points={hist.purchases.map((p, i) => `${hist.purchases.length === 1 ? 50 : (i / (hist.purchases.length - 1)) * 98 + 1},${yOf(p.price_paise)}`).join(" ")} />
              {hist.purchases.map((p, i) => <circle key={p.purchase_id + i} r="1.1" cx={hist.purchases.length === 1 ? 50 : (i / (hist.purchases.length - 1)) * 98 + 1} cy={yOf(p.price_paise)}><title>{`${day(p.date)}: ${formatPaise(p.price_paise)}/${hist.per}${p.supplier ? " · " + p.supplier : ""}`}</title></circle>)}
            </svg>
            {hist.by_supplier.length > 1 && <p className="small">Cheapest on average: <strong>{hist.by_supplier[0].supplier}</strong> {formatPaise(hist.by_supplier[0].average_paise)}/{hist.per}
              {hist.by_supplier.slice(1).map((s) => ` · ${s.supplier} ${formatPaise(s.average_paise)}`).join("")}</p>}
            <table className="table stack-sm">
              <thead><tr><th>Date</th><th>Supplier</th><th>Bill</th><th className="num">Quantity</th><th className="num">Amount</th><th className="num">Per {hist.per}</th></tr></thead>
              <tbody>{[...hist.purchases].reverse().map((p, i) => (
                <tr key={p.purchase_id + i}><td>{day(p.date)}</td><td>{p.supplier || "—"}</td><td>{p.invoice_no || "—"}</td>
                  <td className="num">{Number((p.qty_m / 1000).toFixed(3))} {p.unit}</td><td className="num">{formatPaise(p.amount_paise)}</td><td className="num">{formatPaise(p.price_paise)}</td></tr>))}</tbody>
            </table>
          </>))}
      </Card>

      {pairs && (pairs.items.length > 0 || pairs.suppliers.length > 0) && (
        <Card title="Looks like the same thing twice">
          <p className="muted small">Merging moves all purchases, stock, recipes and dues to the one you keep. The suggestion keeps the one used more.</p>
          <table className="table stack-sm">
            <thead><tr><th>Keep</th><th>Merge into it</th><th /></tr></thead>
            <tbody>
              {pairs.items.map((p) => (
                <tr key={"i" + p.drop.id + p.keep.id}><td>{p.keep.name} <span className="muted small">· item · {p.keep.purchases} bills</span></td>
                  <td>{p.drop.name} <span className="muted small">· {p.drop.purchases} bills</span></td>
                  <td><Button variant="ghost" disabled={busy} onClick={() => merge("items", p)}>Merge</Button></td></tr>))}
              {pairs.suppliers.map((p) => (
                <tr key={"s" + p.drop.id + p.keep.id}><td>{p.keep.name} <span className="muted small">· supplier · {p.keep.bills} bills</span></td>
                  <td>{p.drop.name} <span className="muted small">· {p.drop.bills} bills</span></td>
                  <td><Button variant="ghost" disabled={busy} onClick={() => merge("suppliers", p)}>Merge</Button></td></tr>))}
            </tbody>
          </table>
        </Card>)}
    </>
  );
}

interface Insights { bills: number; total_paise: number; average_bill_paise: number; first: string | null; last: string | null; months: { month: string; total_paise: number }[]; top_items: { name: string; amount_paise: number; times: number }[] }

/** Supplier dues › a supplier: spend by month and what is bought from them most. */
export function SupplierInsights({ supplierId }: { supplierId: string }) {
  const [d, setD] = useState<Insights | null>(null);
  useEffect(() => { api<Insights>(`/inventory/suppliers/${supplierId}/insights`).then(setD).catch(() => setD(null)); }, [supplierId]);
  if (!d || d.bills === 0) return null;
  const max = Math.max(1, ...d.months.map((m) => m.total_paise));
  return (
    <Card title="Buying from them">
      <p className="small">{d.bills} bills, {formatPaise(d.total_paise)} in all · about {formatPaise(d.average_bill_paise)} a bill{d.last ? ` · last ${day(d.last)}` : ""}</p>
      <div className="inv-trend" role="img" aria-label="Spend by month">
        {d.months.map((m) => (
          <div key={m.month} className="inv-trend-col">
            <div className="inv-trend-bars"><span className="tb inv" style={{ height: `${Math.round((m.total_paise / max) * 120)}px` }} title={`${m.month}: ${formatPaise(m.total_paise)}`} /></div>
            <small>{new Date(m.month + "-01T00:00:00").toLocaleDateString("en-IN", { month: "narrow" })}</small>
          </div>))}
      </div>
      {d.top_items.length > 0 && (
        <table className="table"><tbody>{d.top_items.slice(0, 6).map((t) => (
          <tr key={t.name}><td>{t.name} <span className="muted small">· {t.times}×</span></td><td className="num">{formatPaise(t.amount_paise)}</td></tr>))}</tbody></table>)}
    </Card>
  );
}
