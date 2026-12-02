import { useCallback, useEffect, useMemo, useState } from "react";
import { api, tokenStore } from "../api";
import { formatPaise } from "../money";
import { useBack } from "../useBack";
import { Button, Card, ErrorText, Input, Select, useAction } from "../ui";

interface Leg { ledger: string; paise: number }
interface V {
  number: string; type: string; type_label: string; date: string; party: string; debit: Leg[]; credit: Leg[];
  amount_paise: number; mode: string; narration: string; flag: string | null; note: string | null;
}
interface Reg {
  from: string; to: string; company: string; vouchers: V[];
  summary: { count: number; flagged: number; disallowed_paise: number; cash_out_paise: number; by_type: { type: string; label: string; count: number; paise: number }[] };
}
const thisMonth = () => new Date().toISOString().slice(0, 7);
const shift = (m: string, by: number) => { const d = new Date(m + "-01T00:00:00"); d.setMonth(d.getMonth() + by); return d.toISOString().slice(0, 7); };
const lastDay = (m: string) => { const [y, mo] = m.split("-").map(Number); return `${m}-${String(new Date(y, mo, 0).getDate()).padStart(2, "0")}`; };
const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** Rupees in words, Indian style: 1,23,456.50 → "One Lakh Twenty Three Thousand Four Hundred Fifty Six Rupees and Fifty Paise Only". */
export function inWords(paise: number): string {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen",
    "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const two = (n: number) => (n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]}${n % 10 ? " " + ones[n % 10] : ""}`);
  const three = (n: number) => (n >= 100 ? `${ones[Math.floor(n / 100)]} Hundred${n % 100 ? " " + two(n % 100) : ""}` : two(n));
  let r = Math.floor(Math.abs(paise) / 100);
  const p = Math.abs(paise) % 100;
  const parts: string[] = [];
  const cr = Math.floor(r / 10000000); r %= 10000000;
  const lakh = Math.floor(r / 100000); r %= 100000;
  const th = Math.floor(r / 1000); r %= 1000;
  if (cr) parts.push(`${three(cr)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (th) parts.push(`${two(th)} Thousand`);
  if (r) parts.push(three(r));
  return `${parts.join(" ") || "Zero"} Rupees${p ? ` and ${two(p)} Paise` : ""} Only`;
}

function slipHtml(v: V, company: string): string {
  const rows = [...v.debit.map((l) => `<tr><td>${esc(l.ledger)} A/c</td><td>Dr</td><td>${formatPaise(l.paise)}</td><td></td></tr>`),
    ...v.credit.map((l) => `<tr><td>&nbsp;&nbsp;To ${esc(l.ledger)} A/c</td><td>Cr</td><td></td><td>${formatPaise(l.paise)}</td></tr>`)].join("");
  return `<section class="slip"><header><h2>${esc(company)}</h2><h3>${esc(v.type_label)} voucher</h3></header>
    <div class="meta"><span>No. <b>${esc(v.number)}</b></span><span>Date <b>${day(v.date)}</b></span><span>Mode <b>${esc(v.mode)}</b></span></div>
    ${v.flag ? `<p class="flag">⚠ ${esc(v.flag)}</p>` : ""}
    <table><thead><tr><th>Particulars</th><th></th><th>Debit</th><th>Credit</th></tr></thead><tbody>${rows}
    <tr class="tot"><td>Total</td><td></td><td>${formatPaise(v.amount_paise)}</td><td>${formatPaise(v.amount_paise)}</td></tr></tbody></table>
    <p><b>Amount in words:</b> ${inWords(v.amount_paise)}</p>
    <p><b>Narration:</b> ${esc(v.narration)}${v.note ? ` · ${esc(v.note)}` : ""}</p>
    <div class="sign"><span>Prepared by</span><span>Approved by</span><span>Received by</span></div></section>`;
}

function printSlips(list: V[], company: string, title: string) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    body{font-family:system-ui,sans-serif;color:#111;margin:0}.slip{max-width:720px;margin:24px auto;padding:24px;border:1px solid #ccc;page-break-after:always}
    header{text-align:center;border-bottom:2px solid #111;padding-bottom:8px}h2{margin:0;font-size:20px}h3{margin:4px 0 0;font-size:14px;letter-spacing:.08em;text-transform:uppercase}
    .meta{display:flex;justify-content:space-between;margin:12px 0;font-size:13px}table{width:100%;border-collapse:collapse;margin:8px 0;font-size:13px}
    th,td{border-bottom:1px solid #ddd;padding:6px;text-align:left}th:nth-child(n+3),td:nth-child(n+3){text-align:right;font-variant-numeric:tabular-nums}
    tr.tot td{font-weight:700;border-top:2px solid #111}.flag{background:#fff3cd;border:1px solid #e0b100;padding:8px;font-size:12px}
    p{font-size:13px}.sign{display:flex;justify-content:space-between;margin-top:48px;font-size:12px}.sign span{border-top:1px solid #111;padding-top:4px;width:28%;text-align:center}
    @media print{.slip{border:none;margin:0 auto}button{display:none}}</style></head><body>
    <button onclick="print()" style="position:fixed;top:12px;right:12px;padding:8px 14px">Print / Save as PDF</button>
    ${list.map((v) => slipHtml(v, company)).join("")}</body></html>`;
  const w = window.open("", "_blank");
  if (w) { w.document.write(html); w.document.close(); }
}

/** Money › Vouchers: every payment, receipt and contra as a Tally-style voucher for the CA, numbered per type and month,
 *  with the Section 40A(3) cash check, printable slips, CSV and Tally XML (from Ease My Bill's vouchers). */
export default function Vouchers() {
  const [month, setMonth] = useState(thisMonth());
  const [reg, setReg] = useState<Reg | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [type, setType] = useState("");
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<V | null>(null);
  const [note, setNote] = useState("");
  const { busy, error, run } = useAction();
  useBack(!!open, () => setOpen(null));
  const range = `date_from=${month}-01&date_to=${lastDay(month)}`;
  const load = useCallback(() => {
    setReg(null);
    api<Reg>(`/vouchers?${range}`).then((r) => { setReg(r); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load the vouchers"));
  }, [range]);
  useEffect(load, [load]);

  const shown = useMemo(() => (reg?.vouchers || []).filter((v) => (!type || v.type === type) && (!onlyFlagged || v.flag)
    && (!q || `${v.number} ${v.party} ${v.narration}`.toLowerCase().includes(q.toLowerCase()))), [reg, type, onlyFlagged, q]);

  const csv = () => {
    const head = ["Number", "Date", "Type", "Party", "Debit ledger", "Credit ledger", "Amount", "Mode", "Narration", "Note", "Section 40A(3)"];
    const cell = (x: string) => `"${x.replace(/"/g, '""')}"`;
    const lines = shown.map((v) => [v.number, v.date, v.type_label, v.party, v.debit.map((l) => l.ledger).join(" + "), v.credit.map((l) => l.ledger).join(" + "),
      (v.amount_paise / 100).toFixed(2), v.mode, v.narration, v.note || "", v.flag ? "Not allowed" : ""].map(cell).join(","));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([[head.map(cell).join(","), ...lines].join("\n")], { type: "text/csv" }));
    a.download = `vouchers-${month}.csv`; a.click();
  };
  const tallyXml = () => run(async () => {
    const r = await fetch(`/api/vouchers/tally?${range}`, { headers: { Authorization: `Bearer ${tokenStore.get()}` } });
    if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail || "Couldn't make the file");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await r.blob()); a.download = `vouchers-${month}.xml`; a.click();
  });
  const saveNote = () => run(async () => {
    const r = await api<{ number: string; note: string | null }>("/vouchers/note", { method: "PUT", body: { number: open!.number, note } });
    setReg((g) => g && { ...g, vouchers: g.vouchers.map((v) => (v.number === r.number ? { ...v, note: r.note } : v)) });
    setOpen((o) => o && { ...o, note: r.note });
  });

  if (open && reg) return (
    <div className="stack">
      <h1>{open.number}</h1>
      <Card title={`${open.type_label} voucher · ${day(open.date)}`} actions={<Button onClick={() => printSlips([open], reg.company, open.number)}>Print</Button>}>
        {open.flag && <p className="banner warn small">{open.flag}</p>}
        <table className="table">
          <tbody>
            {open.debit.map((l) => <tr key={"d" + l.ledger}><td>Dr {l.ledger}</td><td className="num">{formatPaise(l.paise)}</td></tr>)}
            {open.credit.map((l) => <tr key={"c" + l.ledger}><td>Cr To {l.ledger}</td><td className="num">{formatPaise(l.paise)}</td></tr>)}
          </tbody>
        </table>
        <p className="small"><strong>{inWords(open.amount_paise)}</strong></p>
        <p className="small muted">{open.narration} · paid by {open.mode}</p>
        <div className="row wrap">
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note for the CA (shows on the slip and in Tally)" aria-label="Note" style={{ flex: 1, minWidth: 220 }} />
          <Button variant="ghost" disabled={busy || note === (open.note || "")} onClick={saveNote}>Save note</Button>
        </div>
        <ErrorText error={error} />
      </Card>
      <Button variant="ghost" onClick={() => setOpen(null)}>‹ All vouchers</Button>
    </div>
  );

  return (
    <div className="stack">
      <h1>Vouchers</h1>
      <div className="row wrap">
        <Button variant="ghost" onClick={() => setMonth(shift(month, -1))} aria-label="Previous month">‹</Button>
        <Input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" style={{ maxWidth: 190 }} />
        <Button variant="ghost" disabled={month >= thisMonth()} onClick={() => setMonth(shift(month, 1))} aria-label="Next month">›</Button>
      </div>
      <ErrorText error={err} />
      {reg && (
        <div className="stats">
          <div className="stat"><span>Vouchers</span><strong>{reg.summary.count}</strong></div>
          <div className="stat"><span>Paid in cash</span><strong>{formatPaise(reg.summary.cash_out_paise)}</strong></div>
          <div className="stat"><span>Over the 40A(3) cash limit</span><strong>{reg.summary.flagged}</strong></div>
          <div className="stat"><span>Can't be claimed</span><strong>{formatPaise(reg.summary.disallowed_paise)}</strong></div>
        </div>
      )}
      {reg && reg.summary.flagged > 0 && (
        <Card title="Section 40A(3) cash check">
          <p className="small">Cash paid to one party on one day above ₹10,000 (₹35,000 for transport) can't be claimed as an expense.
            {" "}{reg.summary.flagged} voucher{reg.summary.flagged === 1 ? "" : "s"} this month went over, {formatPaise(reg.summary.disallowed_paise)} in all. Pay these parties by bank or UPI above the limit.</p>
          <Button variant="ghost" onClick={() => { setOnlyFlagged(true); setType(""); }}>Show them</Button>
        </Card>
      )}
      <Card title="Register" actions={
        <div className="row wrap">
          <Button variant="ghost" disabled={!shown.length} onClick={() => printSlips(shown, reg!.company, `Vouchers ${month}`)}>Print all</Button>
          <Button variant="ghost" disabled={!shown.length} onClick={csv}>CSV</Button>
          <Button variant="ghost" disabled={busy || !reg?.vouchers.length} onClick={tallyXml}>Tally XML</Button>
        </div>}>
        <div className="row wrap">
          <Select value={type} onChange={(e) => setType(e.target.value)} aria-label="Voucher type" style={{ maxWidth: 220 }}>
            <option value="">All types</option>
            {reg?.summary.by_type.map((b) => <option key={b.type} value={b.type}>{b.label} ({b.count})</option>)}
          </Select>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search party or number" aria-label="Search" style={{ maxWidth: 240 }} />
          <label className="row nowrap small"><input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} /> Only over the cash limit</label>
        </div>
        <ErrorText error={error} />
        {!reg ? <p className="muted">Loading…</p> : shown.length === 0 ? <p className="muted">No vouchers{reg.vouchers.length ? " match" : " this month"}.</p> : (
          <table className="table stack-sm">
            <thead><tr><th>No.</th><th>Date</th><th>Type</th><th>Party</th><th className="num">Amount</th><th>Mode</th></tr></thead>
            <tbody>
              {shown.map((v) => (
                <tr key={v.number} className="clickable" onClick={() => { setOpen(v); setNote(v.note || ""); }}>
                  <td><button type="button" className="link">{v.number}</button>{v.flag ? " ⚠" : ""}</td>
                  <td>{day(v.date)}</td>
                  <td>{v.type_label}</td>
                  <td>{v.party}</td>
                  <td className="num">{formatPaise(v.amount_paise)}</td>
                  <td>{v.mode}</td>
                </tr>))}
            </tbody>
          </table>
        )}
        <p className="muted small">Built from the cash drawer, petty and daily-sheet expenses, staff advances and salary, supplier payments and sorted bank lines, the same way as the Tally export. A voucher keeps its number once given.</p>
      </Card>
    </div>
  );
}
