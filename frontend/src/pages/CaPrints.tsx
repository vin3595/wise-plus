import { useEffect, useState } from "react";
import { api } from "../api";
import { formatPaise } from "../money";
import { Button, Card, ErrorText, Field, Input, Toggle, useAction } from "../ui";

const esc = (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const day = (d: string) => new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
const CSS = `body{font:12px/1.4 system-ui,sans-serif;color:#111;max-width:820px;margin:16px auto;padding:0 12px}h1{font-size:18px;margin:0}h2{font-size:15px;margin:18px 0 4px}
table{width:100%;border-collapse:collapse;margin:6px 0}th,td{border-bottom:1px solid #ddd;padding:4px 6px;text-align:left}th{background:#f3f4f6}.n{text-align:right;font-variant-numeric:tabular-nums}
.tot td{font-weight:700;border-top:2px solid #111}.page{page-break-after:always}.muted{color:#666}@media print{button{display:none}}`;

function openPrint(title: string, body: string) {
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head><body>
    <button onclick="print()" style="float:right;padding:6px 12px">Print / Save as PDF</button>${body}</body></html>`);
  w.document.close();
}

interface Entry { date: string; kind: string; ref: string | null; debit_paise: number; credit_paise: number; balance_paise: number; mode?: string; note?: string | null }
const KIND: Record<string, string> = { opening: "Opening balance", bill: "Bill", payment: "Payment", debit_note: "Debit note", credit_note: "Credit note", cash_drawer: "Paid from cash drawer" };

/** Accounts › for the CA: every supplier's statement for the period, one page each, and the month's GST summary. */
export function CaPrints({ d1, d2, company, gst }: { d1: string; d2: string; company: string; gst: boolean }) {
  const { busy, error, run } = useAction();
  const statements = () => run(async () => {
    const bal = await api<{ suppliers: { supplier_id: string; name: string }[] }>("/ledger/suppliers?all=true");
    const pages: string[] = [];
    for (const s of bal.suppliers) {
      const st = await api<{ entries: Entry[] }>(`/ledger/suppliers/${s.supplier_id}`);
      const before = st.entries.filter((e) => e.date.slice(0, 10) < d1);
      const inside = st.entries.filter((e) => e.date.slice(0, 10) >= d1 && e.date.slice(0, 10) <= d2);
      if (!inside.length) continue;
      const opening = before.length ? before[before.length - 1].balance_paise : 0;
      const close = inside[inside.length - 1].balance_paise;
      pages.push(`<section class="page"><h1>${esc(company)}</h1><p class="muted">Statement of account · ${esc(s.name)} · ${day(d1)} to ${day(d2)}</p>
        <table><thead><tr><th>Date</th><th>Particulars</th><th>Ref.</th><th class="n">Bill (Dr)</th><th class="n">Paid (Cr)</th><th class="n">Balance</th></tr></thead><tbody>
        <tr><td>${day(d1)}</td><td>Opening balance</td><td></td><td></td><td></td><td class="n">${formatPaise(opening)}</td></tr>
        ${inside.map((e) => `<tr><td>${day(e.date)}</td><td>${esc(KIND[e.kind] || e.kind)}${e.mode ? ` (${esc(e.mode)})` : ""}${e.note ? ` · ${esc(e.note)}` : ""}</td><td>${esc(e.ref || "")}</td>
          <td class="n">${e.debit_paise ? formatPaise(e.debit_paise) : ""}</td><td class="n">${e.credit_paise ? formatPaise(e.credit_paise) : ""}</td><td class="n">${formatPaise(e.balance_paise)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="3">Closing balance (we owe)</td><td class="n">${formatPaise(inside.reduce((t, e) => t + e.debit_paise, 0))}</td>
          <td class="n">${formatPaise(inside.reduce((t, e) => t + e.credit_paise, 0))}</td><td class="n">${formatPaise(close)}</td></tr></tbody></table></section>`);
    }
    if (!pages.length) throw new Error("No supplier bills or payments in these dates");
    openPrint(`Supplier statements ${d1} to ${d2}`, pages.join(""));
  });

  const gstSummary = () => run(async () => {
    const month = d1.slice(0, 7);
    type S = { taxable_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number };
    const [g1, g3] = await Promise.all([
      api<{ gstin: string | null; b2b: (S & { number: string; date: string; customer: string; gstin: string; value_paise: number })[]; b2cs: (S & { gst_bp: number; place_of_supply: string })[];
        cdnr: (S & { number: string })[]; cdnur: (S & { number: string })[]; hsn: (S & { hsn: string; description: string; qty: number; gst_bp: number; uqc: string })[];
        docs: { series: string; from: string; to: string; total: number; cancelled: number }[]; totals: S }>(`/invoicing/gstr1?month=${month}`),
      api<{ outward: S & { nil_rated_paise: number }; itc: S & { bills: number }; payable: { igst_paise: number; cgst_paise: number; sgst_paise: number; total_paise: number } }>(`/invoicing/gstr3b?month=${month}`),
    ]);
    const row = (label: string, s: S) => `<tr><td>${esc(label)}</td><td class="n">${formatPaise(s.taxable_paise)}</td><td class="n">${formatPaise(s.cgst_paise)}</td><td class="n">${formatPaise(s.sgst_paise)}</td><td class="n">${formatPaise(s.igst_paise)}</td></tr>`;
    const head = `<thead><tr><th></th><th class="n">Taxable</th><th class="n">CGST</th><th class="n">SGST</th><th class="n">IGST</th></tr></thead>`;
    const add = (l: S[]): S => l.reduce((a, x) => ({ taxable_paise: a.taxable_paise + x.taxable_paise, cgst_paise: a.cgst_paise + x.cgst_paise, sgst_paise: a.sgst_paise + x.sgst_paise, igst_paise: a.igst_paise + x.igst_paise }), { taxable_paise: 0, cgst_paise: 0, sgst_paise: 0, igst_paise: 0 });
    const label = new Date(month + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });
    openPrint(`GST summary ${month}`, `<h1>${esc(company)}</h1><p class="muted">GST summary · ${label}${g1.gstin ? ` · GSTIN ${esc(g1.gstin)}` : ""}</p>
      <h2>GSTR-3B</h2><table>${head}<tbody>${row("3.1(a) Outward taxable supplies", g3.outward)}
        ${g3.outward.nil_rated_paise ? `<tr><td>3.1(c) Nil rated / exempt</td><td class="n">${formatPaise(g3.outward.nil_rated_paise)}</td><td></td><td></td><td></td></tr>` : ""}
        ${row(`4(A) Input tax credit (${g3.itc.bills} purchase bills)`, g3.itc)}
        <tr class="tot"><td>Tax to pay in cash</td><td class="n">${formatPaise(g3.payable.total_paise)}</td><td class="n">${formatPaise(g3.payable.cgst_paise)}</td><td class="n">${formatPaise(g3.payable.sgst_paise)}</td><td class="n">${formatPaise(g3.payable.igst_paise)}</td></tr></tbody></table>
      <h2>GSTR-1</h2><table>${head}<tbody>${row(`B2B (${g1.b2b.length} invoices)`, add(g1.b2b))}${row("B2C (by rate)", add(g1.b2cs))}
        ${g1.cdnr.length + g1.cdnur.length ? row("Credit / debit notes", add([...g1.cdnr, ...g1.cdnur])) : ""}
        <tr class="tot"><td>Net</td><td class="n">${formatPaise(g1.totals.taxable_paise)}</td><td class="n">${formatPaise(g1.totals.cgst_paise)}</td><td class="n">${formatPaise(g1.totals.sgst_paise)}</td><td class="n">${formatPaise(g1.totals.igst_paise)}</td></tr></tbody></table>
      <h2>B2C by rate</h2><table><thead><tr><th>Rate</th><th>Place</th><th class="n">Taxable</th><th class="n">CGST</th><th class="n">SGST</th><th class="n">IGST</th></tr></thead><tbody>
        ${g1.b2cs.map((r) => `<tr><td>${r.gst_bp / 100}%</td><td>${esc(r.place_of_supply)}</td><td class="n">${formatPaise(r.taxable_paise)}</td><td class="n">${formatPaise(r.cgst_paise)}</td><td class="n">${formatPaise(r.sgst_paise)}</td><td class="n">${formatPaise(r.igst_paise)}</td></tr>`).join("")}</tbody></table>
      ${g1.b2b.length ? `<h2>B2B invoices</h2><table><thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>GSTIN</th><th class="n">Taxable</th><th class="n">Value</th></tr></thead><tbody>
        ${g1.b2b.map((r) => `<tr><td>${esc(r.number)}</td><td>${day(r.date)}</td><td>${esc(r.customer)}</td><td>${esc(r.gstin)}</td><td class="n">${formatPaise(r.taxable_paise)}</td><td class="n">${formatPaise(r.value_paise)}</td></tr>`).join("")}</tbody></table>` : ""}
      <h2>HSN summary</h2><table><thead><tr><th>HSN</th><th>Description</th><th class="n">Qty</th><th>Rate</th><th class="n">Taxable</th><th class="n">Tax</th></tr></thead><tbody>
        ${g1.hsn.map((r) => `<tr><td>${esc(r.hsn)}</td><td>${esc(r.description || "")}</td><td class="n">${Number(r.qty.toFixed(3))} ${esc(r.uqc)}</td><td>${r.gst_bp / 100}%</td><td class="n">${formatPaise(r.taxable_paise)}</td><td class="n">${formatPaise(r.cgst_paise + r.sgst_paise + r.igst_paise)}</td></tr>`).join("")}</tbody></table>
      <h2>Documents issued</h2><table><thead><tr><th>Series</th><th>From</th><th>To</th><th class="n">Total</th><th class="n">Cancelled</th></tr></thead><tbody>
        ${g1.docs.map((d) => `<tr><td>${esc(d.series)}</td><td>${esc(d.from)}</td><td>${esc(d.to)}</td><td class="n">${d.total}</td><td class="n">${d.cancelled}</td></tr>`).join("")}</tbody></table>
      <p class="muted">Input tax credit is from purchase bills entered in the app; check it against GSTR-2B before filing.</p>`);
  });

  return (
    <Card title="Printouts for the CA">
      <p className="muted small">Open as a page you can print or save as PDF.</p>
      <div className="row wrap">
        <Button variant="ghost" disabled={busy} onClick={statements}>Supplier statements ({day(d1)} – {day(d2)})</Button>
        {gst && <Button variant="ghost" disabled={busy} onClick={gstSummary}>GST summary for {new Date(d1.slice(0, 7) + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" })}</Button>}
      </div>
      <ErrorText error={error} />
    </Card>
  );
}

/** Accounts › Monday summary email: last week's sales, bills, expenses and what needs the owner. */
export function WeeklyEmail({ canEdit }: { canEdit: boolean }) {
  const [c, setC] = useState<{ enabled: boolean; email: string | null; to: string[] } | null>(null);
  const [email, setEmail] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => { api<typeof c>("/tenant/weekly-report").then((x) => { setC(x); setEmail(x?.email || ""); }).catch(() => undefined); }, []);
  if (!c) return null;
  const save = (enabled: boolean, test = false) => run(async () => {
    const r = await api<{ enabled: boolean; email: string | null; to: string[]; sent: boolean }>(`/tenant/weekly-report${test ? "?test=true" : ""}`, { method: "PUT", body: { enabled, email: email || null } });
    setC(r); setNote(r.sent ? `A sample went to ${r.to.join(", ")}.` : "Saved.");
  });
  return (
    <Card title="Monday summary email">
      <p className="muted small">Every Monday night: last week's sales (and the change on the week before), supplier bills, petty expenses, what business customers owe, and anything that needs you.</p>
      <Toggle checked={c.enabled} onChange={(v) => { if (canEdit && !busy) save(v); }} label={c.enabled ? `On · to ${c.to.join(", ") || "no address yet"}` : "Off"} />
      {canEdit && (
        <div className="row wrap">
          <Field label="Send to" hint="Leave empty for the owner's email. Several: separate with commas."><Input type="email" multiple value={email} maxLength={200} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Button variant="ghost" disabled={busy} onClick={() => save(c.enabled)}>Save</Button>
          <Button variant="ghost" disabled={busy} onClick={() => save(c.enabled, true)}>Send a sample now</Button>
        </div>)}
      {note && <p className="small">{note}</p>}
      <ErrorText error={error} />
    </Card>
  );
}
