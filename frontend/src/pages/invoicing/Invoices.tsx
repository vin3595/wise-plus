import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { formatPaise, inputToPaise, paiseToInput } from "../../money";
import { useSession } from "../../session";
import { useBack } from "../../useBack";
import { Button, Card, ErrorText, Field, Input, Select, useAction } from "../../ui";
import DocEditor from "./DocEditor";
import { type Brief, type Customer, type Doc, type DocType, MODES, type Pay, STATUS_LABEL, TYPE_LABEL, day, pct, printDoc, today } from "./shared";

type Tab = "overview" | "invoices" | "quotes" | "notes" | "customers" | "payments" | "gst" | "settings";
type View = { kind: "list" } | { kind: "doc"; id: string } | { kind: "edit"; type: DocType; doc?: Doc; customer?: string; against?: string }
  | { kind: "customer"; id: string } | { kind: "customerForm"; c?: Customer };
const TABS: [Tab, string][] = [["overview", "Overview"], ["invoices", "Invoices"], ["quotes", "Quotes"], ["notes", "Credit / debit notes"],
  ["customers", "Customers"], ["payments", "Payments"], ["gst", "GST returns"], ["settings", "Settings"]];
const statusClass = (s: string, overdue = 0) => `st-pill ${s === "paid" ? "ok" : s === "cancelled" || s === "converted" ? "off" : overdue > 0 ? "bad" : s === "draft" ? "" : "warn"}`;

/** Money › B2B invoices: GST invoices, quotes and notes for business customers, their payments and what they owe,
 *  and GSTR-1 / GSTR-3B (from Ease My Bill's invoicing). */
export default function Invoices() {
  const { can } = useSession();
  const [tab, setTab] = useState<Tab>("overview");
  const [view, setView] = useState<View>({ kind: "list" });
  const [customers, setCustomers] = useState<Customer[]>([]);
  const loadCustomers = useCallback(() => api<Customer[]>("/invoicing/customers?all=true").then(setCustomers).catch(() => undefined), []);
  useEffect(() => { loadCustomers(); }, [loadCustomers]);
  useBack(view.kind !== "list", () => setView({ kind: "list" }));
  const back = () => { setView({ kind: "list" }); loadCustomers(); };

  if (view.kind === "edit") return (
    <DocEditor docType={view.type} doc={view.doc || null} customers={customers} presetCustomer={view.customer} presetAgainst={view.against}
      onCustomerAdded={(c) => setCustomers((l) => [...l, c])} onCancel={back} onSaved={(d) => setView({ kind: "doc", id: d.id })} />);
  if (view.kind === "doc") return <DocView id={view.id} go={setView} onBack={back} />;
  if (view.kind === "customer") return <CustomerView id={view.id} go={setView} onBack={back} />;
  if (view.kind === "customerForm") return <CustomerForm c={view.c} onDone={(c) => { loadCustomers(); setView(c ? { kind: "customer", id: c.id } : { kind: "list" }); }} />;

  return (
    <div className="stack">
      <div className="row wrap between">
        <h1>B2B invoices</h1>
        <div className="row wrap">
          <Button onClick={() => setView({ kind: "edit", type: "invoice" })}>New invoice</Button>
          <Button variant="ghost" onClick={() => setView({ kind: "edit", type: "quote" })}>New quote</Button>
        </div>
      </div>
      <div className="pill-tabs" role="tablist">
        {TABS.filter(([t]) => t !== "settings" || can("tenant.settings")).map(([t, l]) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>{l}</button>))}
      </div>
      {tab === "overview" && <Overview go={setView} />}
      {tab === "invoices" && <DocList types={["invoice"]} go={setView} />}
      {tab === "quotes" && <DocList types={["quote"]} go={setView} />}
      {tab === "notes" && <DocList types={["credit_note", "debit_note"]} go={setView} />}
      {tab === "customers" && <CustomerList customers={customers} go={setView} />}
      {tab === "payments" && <Payments customers={customers} />}
      {tab === "gst" && <GstReturns />}
      {tab === "settings" && <SettingsCard />}
    </div>
  );
}

interface Ov {
  receivable_paise: number; overdue_paise: number; aging: Record<string, number>; month_invoiced_paise: number; month_collected_paise: number;
  drafts: number; open_quotes: number; trend: { month: string; invoiced_paise: number; collected_paise: number }[];
  top_customers: { customer_id: string; name: string; total_paise: number; count: number }[];
  overdue_customers: { customer_id: string; name: string; overdue_paise: number; oldest_days: number }[];
  aging_by_customer: ({ customer_id: string; name: string; due_paise: number } & Record<string, number | string>)[];
  avg_days_to_collect: number | null; recent_payments: Pay[];
}
const BUCKETS = ["current", "1-30", "31-60", "61-90", "90+"];
const BUCKET_LABEL: Record<string, string> = { current: "Not due", "1-30": "1–30 days late", "31-60": "31–60", "61-90": "61–90", "90+": "90+ days" };
const monthName = (m: string) => new Date(m + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short" });

function Overview({ go }: { go: (v: View) => void }) {
  const [o, setO] = useState<Ov | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Ov>("/invoicing/overview").then(setO).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load")); }, []);
  if (err) return <ErrorText error={err} />;
  if (!o) return <p className="muted">Loading…</p>;
  const max = Math.max(1, ...o.trend.map((t) => Math.max(t.invoiced_paise, t.collected_paise)));
  return (
    <>
      <div className="stats">
        <div className="stat"><span>Customers owe you</span><strong>{formatPaise(o.receivable_paise)}</strong></div>
        <div className="stat"><span>Overdue</span><strong>{formatPaise(o.overdue_paise)}</strong></div>
        <div className="stat"><span>Invoiced this month</span><strong>{formatPaise(o.month_invoiced_paise)}</strong></div>
        <div className="stat"><span>Received this month</span><strong>{formatPaise(o.month_collected_paise)}</strong></div>
      </div>
      {(o.drafts > 0 || o.open_quotes > 0 || o.avg_days_to_collect != null) && (
        <p className="muted small">{o.drafts} draft{o.drafts === 1 ? "" : "s"} not issued · {o.open_quotes} open quote{o.open_quotes === 1 ? "" : "s"}
          {o.avg_days_to_collect != null ? ` · customers pay in about ${o.avg_days_to_collect} days` : ""}</p>)}
      <Card title="Who owes how long">
        <div className="aging-bar" aria-label="Receivables by age">
          {BUCKETS.map((b) => o.aging[b] > 0 && <span key={b} className={`ag ag-${b.replace("+", "p")}`} style={{ flex: o.aging[b] }} title={`${BUCKET_LABEL[b]}: ${formatPaise(o.aging[b])}`} />)}
        </div>
        <div className="row wrap small">{BUCKETS.map((b) => <span key={b}><i className={`dot ag-${b.replace("+", "p")}`} /> {BUCKET_LABEL[b]} {formatPaise(o.aging[b])}</span>)}</div>
        {o.aging_by_customer.length > 0 && (
          <table className="table stack-sm">
            <thead><tr><th>Customer</th><th className="num">Owes</th>{BUCKETS.map((b) => <th key={b} className="num">{BUCKET_LABEL[b]}</th>)}</tr></thead>
            <tbody>{o.aging_by_customer.map((c) => (
              <tr key={c.customer_id} className="clickable" onClick={() => go({ kind: "customer", id: c.customer_id })}>
                <td><button type="button" className="link">{c.name}</button></td><td className="num"><strong>{formatPaise(c.due_paise)}</strong></td>
                {BUCKETS.map((b) => <td key={b} className="num">{(c[b] as number) ? formatPaise(c[b] as number) : "—"}</td>)}
              </tr>))}</tbody>
          </table>)}
      </Card>
      <Card title="Last 6 months">
        <div className="inv-trend" role="img" aria-label="Invoiced and received by month">
          {o.trend.map((t) => (
            <div key={t.month} className="inv-trend-col">
              <div className="inv-trend-bars">
                <span className="tb inv" style={{ height: `${Math.round((t.invoiced_paise / max) * 120)}px` }} title={`Invoiced ${formatPaise(t.invoiced_paise)}`} />
                <span className="tb got" style={{ height: `${Math.round((t.collected_paise / max) * 120)}px` }} title={`Received ${formatPaise(t.collected_paise)}`} />
              </div>
              <small>{monthName(t.month)}</small>
            </div>))}
        </div>
        <p className="small"><i className="dot tb-inv" /> Invoiced <i className="dot tb-got" /> Received</p>
      </Card>
      <div className="grid-2">
        <Card title="Top customers (12 months)">
          {o.top_customers.length === 0 ? <p className="muted small">No invoices yet.</p> : (
            <table className="table"><tbody>{o.top_customers.map((c) => (
              <tr key={c.customer_id} className="clickable" onClick={() => go({ kind: "customer", id: c.customer_id })}>
                <td>{c.name} <span className="muted small">· {c.count}</span></td><td className="num">{formatPaise(c.total_paise)}</td></tr>))}</tbody></table>)}
        </Card>
        <Card title="Recent payments">
          {o.recent_payments.length === 0 ? <p className="muted small">None yet.</p> : (
            <table className="table"><tbody>{o.recent_payments.map((p) => (
              <tr key={p.id}><td>{p.customer_name} <span className="muted small">· {day(p.paid_on)}</span></td><td className="num">{formatPaise(p.amount_paise)}</td></tr>))}</tbody></table>)}
        </Card>
      </div>
    </>
  );
}

function DocList({ types, go }: { types: DocType[]; go: (v: View) => void }) {
  const [rows, setRows] = useState<Brief[] | null>(null);
  const [st, setSt] = useState("");
  const [q, setQ] = useState("");
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setRows(null);
    Promise.all(types.map((t) => api<Brief[]>(`/invoicing/docs?doc_type=${t}${st ? `&status=${st}` : ""}`)))
      .then((ls) => setRows(ls.flat().sort((a, b) => b.doc_date.localeCompare(a.doc_date)))).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load"));
  }, [types, st]);
  const shown = (rows || []).filter((r) => !q || `${r.number} ${r.customer_name} ${r.customer_gstin}`.toLowerCase().includes(q.toLowerCase()));
  const isInv = types[0] === "invoice";
  return (
    <Card title={types.map((t) => TYPE_LABEL[t]).join(" / ")} actions={types.length > 1 ? (
      <div className="row wrap"><Button variant="ghost" onClick={() => go({ kind: "edit", type: "credit_note" })}>New credit note</Button>
        <Button variant="ghost" onClick={() => go({ kind: "edit", type: "debit_note" })}>New debit note</Button></div>) : undefined}>
      <div className="row wrap">
        <Select value={st} onChange={(e) => setSt(e.target.value)} aria-label="Status" style={{ maxWidth: 200 }}>
          <option value="">All</option>
          {isInv && <option value="unpaid">Not paid</option>}
          {isInv && <option value="overdue">Overdue</option>}
          <option value="draft">Drafts</option>
          {isInv && <option value="paid">Paid</option>}
          {types[0] === "quote" && <option value="issued">Open</option>}
          <option value="cancelled">Cancelled</option>
        </Select>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number or customer" aria-label="Search" style={{ maxWidth: 260 }} />
      </div>
      <ErrorText error={err} />
      {!rows ? <p className="muted">Loading…</p> : shown.length === 0 ? <p className="muted">Nothing here yet.</p> : (
        <table className="table stack-sm">
          <thead><tr><th>Number</th><th>Date</th><th>Customer</th><th className="num">Total</th>{isInv && <th className="num">Still due</th>}<th>Status</th></tr></thead>
          <tbody>{shown.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => go({ kind: "doc", id: r.id })}>
              <td><button type="button" className="link">{r.number || "Draft"}</button>{types.length > 1 ? <span className="muted small"> · {r.type_label}</span> : null}</td>
              <td>{day(r.doc_date)}</td><td>{r.customer_name}</td><td className="num">{formatPaise(r.total_paise)}</td>
              {isInv && <td className="num">{r.due_paise ? formatPaise(r.due_paise) : "—"}</td>}
              <td><span className={statusClass(r.status, r.overdue_days)}>{r.overdue_days > 0 ? `${r.overdue_days} days late` : STATUS_LABEL[r.status]}</span></td>
            </tr>))}</tbody>
        </table>)}
    </Card>
  );
}

function DocView({ id, go, onBack }: { id: string; go: (v: View) => void; onBack: () => void }) {
  const [d, setD] = useState<Doc | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pay, setPay] = useState<{ amount: string; date: string; mode: string; ref: string } | null>(null);
  const [cancel, setCancel] = useState<string | null>(null);
  const [shared, setShared] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => api<Doc>(`/invoicing/docs/${id}`).then(setD).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load")), [id]);
  useEffect(() => { load(); }, [load]);
  if (err) return <div className="stack"><ErrorText error={err} /><Button variant="ghost" onClick={onBack}>‹ Back</Button></div>;
  if (!d) return <p className="muted">Loading…</p>;
  const act = (path: string, body?: object) => run(async () => { setD(await api<Doc>(`/invoicing/docs/${d.id}/${path}`, { body: body || {} })); });
  const owing = d.doc_type === "invoice" || d.doc_type === "debit_note";
  const share = () => run(async () => {
    const s = await api<{ link: string; text: string; phone: string | null }>(`/invoicing/docs/${d.id}/share`, { body: {} });
    const ph = (s.phone || "").replace(/\D/g, "").slice(-10);
    if (ph.length === 10) window.open(`https://wa.me/91${ph}?text=${encodeURIComponent(s.text)}`, "_blank");
    else if (navigator.share) await navigator.share({ text: s.text }).catch(() => undefined);
    else await navigator.clipboard?.writeText(s.text);
    setShared(s.link);
  });
  const savePay = () => run(async () => {
    const amt = inputToPaise(pay!.amount);
    if (!amt) throw new Error("Enter the amount received");
    await api("/invoicing/payments", { body: { customer_id: d.customer_id, doc_id: d.id, amount_paise: amt, paid_on: pay!.date, mode: pay!.mode, reference: pay!.ref || null } });
    setPay(null); load();
  });
  const del = () => run(async () => { await api(`/invoicing/docs/${d.id}`, { method: "DELETE" }); onBack(); });
  const convert = () => run(async () => { const inv = await api<Doc>(`/invoicing/docs/${d.id}/convert`, { body: {} }); go({ kind: "doc", id: inv.id }); });
  const dup = () => run(async () => { const c = await api<Doc>(`/invoicing/docs/${d.id}/duplicate`, { body: {} }); go({ kind: "doc", id: c.id }); });
  return (
    <div className="stack">
      <div className="row wrap between">
        <h1>{d.number || `Draft ${TYPE_LABEL[d.doc_type].toLowerCase()}`}</h1>
        <span className={statusClass(d.status, d.overdue_days)}>{d.overdue_days > 0 ? `${d.overdue_days} days late` : STATUS_LABEL[d.status]}</span>
      </div>
      <Card title={`${TYPE_LABEL[d.doc_type]} · ${d.customer.name}`}>
        <div className="stats">
          <div className="stat"><span>Total</span><strong>{formatPaise(d.total_paise)}</strong></div>
          {owing && d.status !== "draft" && <div className="stat"><span>Received</span><strong>{formatPaise(d.paid_paise)}</strong></div>}
          {owing && d.status !== "draft" && <div className="stat"><span>Still due</span><strong>{formatPaise(d.due_paise)}</strong></div>}
          <div className="stat"><span>GST</span><strong>{formatPaise(d.cgst_paise + d.sgst_paise + d.igst_paise)}</strong></div>
        </div>
        <p className="small muted">{day(d.doc_date)}{d.due_date ? ` · ${d.doc_type === "quote" ? "valid till" : "due"} ${day(d.due_date)}` : ""} · {d.supply_type === "inter" ? "IGST" : "CGST + SGST"}
          {d.against_number ? ` · against ${d.against_number}` : ""}{d.tds_paise ? ` · TDS ${formatPaise(d.tds_paise)}` : ""}</p>
        <table className="table stack-sm">
          <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">GST</th><th className="num">Amount</th></tr></thead>
          <tbody>{d.lines.map((l, i) => (
            <tr key={i}><td>{l.description}{l.hsn ? <span className="muted small"> · HSN {l.hsn}</span> : null}</td><td className="num">{l.qty} {l.unit}</td>
              <td className="num">{formatPaise(l.rate_paise)}</td><td className="num">{pct(l.gst_bp)}</td><td className="num">{formatPaise(l.total_paise || 0)}</td></tr>))}</tbody>
        </table>
        {d.cancel_reason && <p className="banner warn small">Cancelled: {d.cancel_reason}</p>}
        {shared && <p className="small">Link for the customer: <a href={shared} target="_blank" rel="noreferrer">{shared}</a></p>}
        <div className="row wrap">
          <Button variant="ghost" onClick={() => printDoc(d)}>Print / PDF</Button>
          {d.status === "draft" && <Button disabled={busy} onClick={() => act("issue")}>Issue {TYPE_LABEL[d.doc_type].toLowerCase()}</Button>}
          {(d.status === "draft" || (d.doc_type === "quote" && d.status === "issued")) && <Button variant="ghost" onClick={() => go({ kind: "edit", type: d.doc_type, doc: d })}>Edit</Button>}
          {d.status !== "draft" && d.status !== "cancelled" && <Button variant="ghost" disabled={busy} onClick={share}>Send on WhatsApp</Button>}
          {owing && ["issued", "partial"].includes(d.status) && <Button variant="ghost" onClick={() => setPay({ amount: paiseToInput(d.due_paise), date: today(), mode: "upi", ref: "" })}>Record payment</Button>}
          {d.doc_type === "invoice" && d.status !== "draft" && d.status !== "cancelled" && <Button variant="ghost" onClick={() => go({ kind: "edit", type: "credit_note", customer: d.customer_id, against: d.id })}>Credit note</Button>}
          {d.doc_type === "quote" && ["draft", "issued"].includes(d.status) && <Button variant="ghost" disabled={busy} onClick={convert}>Turn into invoice</Button>}
          {d.converted_to_id && <Button variant="ghost" onClick={() => go({ kind: "doc", id: d.converted_to_id! })}>Open the invoice</Button>}
          <Button variant="ghost" disabled={busy} onClick={dup}>Copy</Button>
          {d.status === "draft" && <Button variant="ghost" className="danger" disabled={busy} onClick={del}>Delete draft</Button>}
          {!["draft", "cancelled", "converted"].includes(d.status) && <Button variant="ghost" className="danger" onClick={() => setCancel("")}>Cancel</Button>}
        </div>
        {pay && (
          <div className="row wrap">
            <Input inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} aria-label="Amount received" style={{ maxWidth: 140 }} />
            <Input type="date" value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} aria-label="Date" style={{ maxWidth: 170 }} />
            <Select value={pay.mode} onChange={(e) => setPay({ ...pay, mode: e.target.value })} aria-label="Mode" style={{ maxWidth: 160 }}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>
            <Input value={pay.ref} onChange={(e) => setPay({ ...pay, ref: e.target.value })} placeholder="UTR / cheque no." aria-label="Reference" style={{ maxWidth: 180 }} />
            <Button disabled={busy} onClick={savePay}>Save payment</Button><Button variant="ghost" onClick={() => setPay(null)}>Close</Button>
          </div>)}
        {cancel != null && (
          <div className="row wrap">
            <Input value={cancel} onChange={(e) => setCancel(e.target.value)} placeholder="Why is it cancelled?" aria-label="Reason" style={{ flex: 1, minWidth: 220 }} />
            <Button className="danger" disabled={busy || cancel.trim().length < 2} onClick={() => act("cancel", { reason: cancel })}>Cancel it</Button>
            <Button variant="ghost" onClick={() => setCancel(null)}>Keep it</Button>
          </div>)}
        <ErrorText error={error} />
      </Card>
      <div className="row wrap">
        <Button variant="ghost" onClick={() => go({ kind: "customer", id: d.customer_id })}>{d.customer.name} ›</Button>
        <Button variant="ghost" onClick={onBack}>‹ All</Button>
      </div>
    </div>
  );
}

function CustomerList({ customers, go }: { customers: Customer[]; go: (v: View) => void }) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const shown = customers.filter((c) => (all || c.active) && (!q || `${c.name} ${c.gstin} ${c.phone}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <Card title="Business customers" actions={<Button onClick={() => go({ kind: "customerForm" })}>Add customer</Button>}>
      <div className="row wrap">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, GSTIN or mobile" aria-label="Search" style={{ maxWidth: 280 }} />
        <label className="row nowrap small"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show archived</label>
      </div>
      {shown.length === 0 ? <p className="muted">No customers yet.</p> : (
        <table className="table stack-sm">
          <thead><tr><th>Name</th><th>GSTIN</th><th>State</th><th className="num">Owes</th><th className="num">Overdue</th></tr></thead>
          <tbody>{shown.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => go({ kind: "customer", id: c.id })}>
              <td><button type="button" className="link">{c.name}</button>{!c.active ? <span className="muted small"> · archived</span> : null}</td>
              <td>{c.gstin || "—"}</td><td>{c.state || "—"}</td>
              <td className="num">{formatPaise(c.balance_paise || 0)}</td><td className="num">{c.overdue_paise ? formatPaise(c.overdue_paise) : "—"}</td>
            </tr>))}</tbody>
        </table>)}
    </Card>
  );
}

interface CustFull extends Customer {
  docs: Brief[]; payments: Pay[]; statement: { date: string; what: string; debit_paise: number; credit_paise: number; balance_paise: number; doc_id?: string }[];
}

function CustomerView({ id, go, onBack }: { id: string; go: (v: View) => void; onBack: () => void }) {
  const [c, setC] = useState<CustFull | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pay, setPay] = useState<{ amount: string; date: string; mode: string; ref: string } | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => api<CustFull>(`/invoicing/customers/${id}`).then(setC).catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load")), [id]);
  useEffect(() => { load(); }, [load]);
  if (err) return <div className="stack"><ErrorText error={err} /><Button variant="ghost" onClick={onBack}>‹ Back</Button></div>;
  if (!c) return <p className="muted">Loading…</p>;
  const savePay = () => run(async () => {
    const amt = inputToPaise(pay!.amount);
    if (!amt) throw new Error("Enter the amount received");
    await api("/invoicing/payments", { body: { customer_id: c.id, amount_paise: amt, paid_on: pay!.date, mode: pay!.mode, reference: pay!.ref || null } });
    setPay(null); load();
  });
  const delPay = (pid: string) => run(async () => { await api(`/invoicing/payments/${pid}`, { method: "DELETE" }); load(); });
  const printStatement = () => {
    const esc = (x: string) => x.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch] as string));
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(c.name)}</title><style>body{font:13px system-ui;max-width:760px;margin:24px auto}
      table{width:100%;border-collapse:collapse}td,th{padding:6px;border-bottom:1px solid #ddd;text-align:left}.n{text-align:right}</style></head><body>
      <h2>Statement of account · ${esc(c.name)}</h2><p>${c.gstin ? "GSTIN " + esc(c.gstin) + " · " : ""}as on ${day(today())}</p>
      <table><thead><tr><th>Date</th><th>Particulars</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead><tbody>
      ${c.statement.map((r) => `<tr><td>${day(r.date)}</td><td>${esc(r.what)}</td><td class="n">${r.debit_paise ? formatPaise(r.debit_paise) : ""}</td><td class="n">${r.credit_paise ? formatPaise(r.credit_paise) : ""}</td><td class="n">${formatPaise(r.balance_paise)}</td></tr>`).join("")}
      </tbody></table><p><b>Balance due: ${formatPaise(c.balance_paise || 0)}</b></p><button onclick="print()">Print</button></body></html>`);
    w.document.close();
  };
  return (
    <div className="stack">
      <h1>{c.name}</h1>
      <div className="stats">
        <div className="stat"><span>Owes you</span><strong>{formatPaise(c.balance_paise || 0)}</strong></div>
        <div className="stat"><span>Overdue</span><strong>{formatPaise(c.overdue_paise || 0)}</strong></div>
        {c.credit_limit_paise ? <div className="stat"><span>Credit limit</span><strong>{formatPaise(c.credit_limit_paise)}</strong></div> : null}
      </div>
      {c.credit_limit_paise && (c.balance_paise || 0) > c.credit_limit_paise ? <p className="banner warn small">Over the credit limit by {formatPaise((c.balance_paise || 0) - c.credit_limit_paise)}.</p> : null}
      <Card title="Details" actions={<Button variant="ghost" onClick={() => go({ kind: "customerForm", c })}>Edit</Button>}>
        <p className="small">{c.gstin ? `GSTIN ${c.gstin}` : "Unregistered"}{c.pan ? ` · PAN ${c.pan}` : ""} · {c.state || "state not set"} · pays in {c.payment_terms_days} days</p>
        <p className="small muted">{[c.address, c.city, c.pincode].filter(Boolean).join(", ")}{c.phone ? ` · ${c.phone}` : ""}{c.email ? ` · ${c.email}` : ""}</p>
        <div className="row wrap">
          <Button onClick={() => go({ kind: "edit", type: "invoice", customer: c.id })}>New invoice</Button>
          <Button variant="ghost" onClick={() => go({ kind: "edit", type: "quote", customer: c.id })}>New quote</Button>
          <Button variant="ghost" onClick={() => setPay({ amount: "", date: today(), mode: "upi", ref: "" })}>Record payment</Button>
          <Button variant="ghost" onClick={printStatement}>Print statement</Button>
        </div>
        {pay && (
          <div className="row wrap">
            <Input inputMode="decimal" value={pay.amount} placeholder="Amount ₹" onChange={(e) => setPay({ ...pay, amount: e.target.value })} aria-label="Amount received" style={{ maxWidth: 140 }} />
            <Input type="date" value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} aria-label="Date" style={{ maxWidth: 170 }} />
            <Select value={pay.mode} onChange={(e) => setPay({ ...pay, mode: e.target.value })} aria-label="Mode" style={{ maxWidth: 160 }}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>
            <Input value={pay.ref} onChange={(e) => setPay({ ...pay, ref: e.target.value })} placeholder="UTR / cheque no." aria-label="Reference" style={{ maxWidth: 180 }} />
            <Button disabled={busy} onClick={savePay}>Save</Button><Button variant="ghost" onClick={() => setPay(null)}>Close</Button>
            <p className="muted small">Pays the oldest invoices first.</p>
          </div>)}
        <ErrorText error={error} />
      </Card>
      <Card title="Statement">
        {c.statement.length === 0 ? <p className="muted small">Nothing yet.</p> : (
          <table className="table stack-sm">
            <thead><tr><th>Date</th><th>Particulars</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
            <tbody>{c.statement.map((r, i) => (
              <tr key={i} className={r.doc_id ? "clickable" : ""} onClick={() => r.doc_id && go({ kind: "doc", id: r.doc_id })}>
                <td>{day(r.date)}</td><td>{r.what}</td><td className="num">{r.debit_paise ? formatPaise(r.debit_paise) : ""}</td>
                <td className="num">{r.credit_paise ? formatPaise(r.credit_paise) : ""}</td><td className="num">{formatPaise(r.balance_paise)}</td></tr>))}</tbody>
          </table>)}
      </Card>
      <Card title="Documents">
        {c.docs.length === 0 ? <p className="muted small">None yet.</p> : (
          <table className="table stack-sm">
            <thead><tr><th>Number</th><th>Type</th><th>Date</th><th className="num">Total</th><th>Status</th></tr></thead>
            <tbody>{c.docs.map((d) => (
              <tr key={d.id} className="clickable" onClick={() => go({ kind: "doc", id: d.id })}>
                <td><button type="button" className="link">{d.number || "Draft"}</button></td><td>{d.type_label}</td><td>{day(d.doc_date)}</td>
                <td className="num">{formatPaise(d.total_paise)}</td><td><span className={statusClass(d.status, d.overdue_days)}>{STATUS_LABEL[d.status]}</span></td></tr>))}</tbody>
          </table>)}
      </Card>
      {c.payments.length > 0 && (
        <Card title="Payments">
          <table className="table stack-sm">
            <thead><tr><th>Date</th><th>Mode</th><th>Reference</th><th className="num">Amount</th><th /></tr></thead>
            <tbody>{c.payments.map((p) => (
              <tr key={p.id}><td>{day(p.paid_on)}</td><td>{p.mode}</td><td>{p.reference || "—"}</td><td className="num">{formatPaise(p.amount_paise)}</td>
                <td><Button variant="ghost" className="danger" disabled={busy} onClick={() => delPay(p.id)}>Delete</Button></td></tr>))}</tbody>
          </table>
        </Card>)}
      <Button variant="ghost" onClick={onBack}>‹ All</Button>
    </div>
  );
}

function CustomerForm({ c, onDone }: { c?: Customer; onDone: (c?: Customer) => void }) {
  const [f, setF] = useState({
    name: c?.name || "", gstin: c?.gstin || "", pan: c?.pan || "", email: c?.email || "", phone: c?.phone || "", address: c?.address || "",
    city: c?.city || "", state_code: c?.state_code || "", pincode: c?.pincode || "", shipping_address: c?.shipping_address || "",
    payment_terms_days: String(c?.payment_terms_days ?? 30), credit_limit: c?.credit_limit_paise ? paiseToInput(c.credit_limit_paise) : "",
    opening: c?.opening_paise ? paiseToInput(c.opening_paise) : "", opening_on: c?.opening_on || "", notes: c?.notes || "", active: c?.active ?? true,
  });
  const [states, setStates] = useState<Record<string, string>>({});
  useEffect(() => { api<{ states: Record<string, string> }>("/invoicing/settings").then((s) => setStates(s.states)).catch(() => undefined); }, []);
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = () => run(async () => {
    const body = { ...f, gstin: f.gstin.trim().toUpperCase() || null, pan: f.pan.trim().toUpperCase() || null, state_code: f.state_code || null,
      payment_terms_days: Number(f.payment_terms_days) || 0, credit_limit_paise: inputToPaise(f.credit_limit) || null,
      opening_paise: inputToPaise(f.opening) || 0, opening_on: f.opening_on || null, tags: [] };
    for (const k of ["email", "phone", "address", "city", "pincode", "shipping_address", "notes"] as const) (body as Record<string, unknown>)[k] = f[k].trim() || null;
    onDone(await api<Customer>(c ? `/invoicing/customers/${c.id}` : "/invoicing/customers", c ? { method: "PUT", body } : { body }));
  });
  const archive = () => run(async () => { await api(`/invoicing/customers/${c!.id}`, { method: "DELETE" }); onDone(); });
  return (
    <div className="stack">
      <h1>{c ? `Edit ${c.name}` : "New business customer"}</h1>
      <Card>
        <div className="grid-2">
          <Field label="Business name"><Input value={f.name} maxLength={120} onChange={set("name")} /></Field>
          <Field label="GSTIN" hint="Leave empty for an unregistered buyer"><Input value={f.gstin} maxLength={15} onChange={(e) => setF({ ...f, gstin: e.target.value.toUpperCase(), state_code: f.state_code || (/^\d{2}/.test(e.target.value) ? e.target.value.slice(0, 2) : "") })} /></Field>
          <Field label="PAN"><Input value={f.pan} maxLength={10} onChange={set("pan")} /></Field>
          <Field label="Mobile (for WhatsApp)"><Input inputMode="tel" value={f.phone} maxLength={15} onChange={set("phone")} /></Field>
          <Field label="Email"><Input type="email" value={f.email} maxLength={120} onChange={set("email")} /></Field>
          <Field label="State"><Select value={f.state_code} onChange={set("state_code")}><option value="">Pick…</option>{Object.entries(states).map(([k, v]) => <option key={k} value={k}>{k} · {v}</option>)}</Select></Field>
          <Field label="Address"><Input value={f.address} maxLength={500} onChange={set("address")} /></Field>
          <Field label="City"><Input value={f.city} maxLength={60} onChange={set("city")} /></Field>
          <Field label="PIN code"><Input inputMode="numeric" value={f.pincode} maxLength={6} onChange={set("pincode")} /></Field>
          <Field label="Ship-to address" hint="If goods go somewhere else"><Input value={f.shipping_address} maxLength={500} onChange={set("shipping_address")} /></Field>
          <Field label="Pays in (days)"><Input inputMode="numeric" value={f.payment_terms_days} onChange={set("payment_terms_days")} /></Field>
          <Field label="Credit limit ₹"><Input inputMode="decimal" value={f.credit_limit} onChange={set("credit_limit")} /></Field>
          <Field label="Opening balance ₹" hint="What they owed before (minus if you owed them)"><Input inputMode="decimal" value={f.opening} onChange={set("opening")} /></Field>
          <Field label="Opening balance as on"><Input type="date" value={f.opening_on} onChange={set("opening_on")} /></Field>
        </div>
        <Field label="Notes"><textarea className="input" rows={2} value={f.notes} maxLength={1000} onChange={set("notes")} /></Field>
        <ErrorText error={error} />
        <div className="row wrap">
          <Button disabled={busy || !f.name.trim()} onClick={save}>Save</Button>
          <Button variant="ghost" onClick={() => onDone(c)}>Cancel</Button>
          {c && c.active && <Button variant="ghost" className="danger" disabled={busy} onClick={archive}>Archive</Button>}
        </div>
      </Card>
    </div>
  );
}

function Payments({ customers }: { customers: Customer[] }) {
  const [rows, setRows] = useState<(Pay & { customer_name: string })[] | null>(null);
  const [f, setF] = useState({ customer: "", invoice: "", amount: "", date: today(), mode: "upi", ref: "" });
  const [open, setOpen] = useState<Brief[]>([]);
  const { busy, error, run } = useAction();
  const load = useCallback(() => api<(Pay & { customer_name: string })[]>("/invoicing/payments").then(setRows), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (f.customer) api<Brief[]>(`/invoicing/docs?doc_type=invoice&customer_id=${f.customer}&status=unpaid`).then(setOpen); else setOpen([]); }, [f.customer]);
  const save = () => run(async () => {
    const amt = inputToPaise(f.amount);
    if (!f.customer || !amt) throw new Error("Pick the customer and enter the amount");
    await api("/invoicing/payments", { body: { customer_id: f.customer, doc_id: f.invoice || null, amount_paise: amt, paid_on: f.date, mode: f.mode, reference: f.ref || null } });
    setF({ ...f, invoice: "", amount: "", ref: "" }); load();
  });
  return (
    <>
      <Card title="Record a payment">
        <div className="grid-2">
          <Field label="Customer"><Select value={f.customer} onChange={(e) => setF({ ...f, customer: e.target.value, invoice: "" })}><option value="">Pick…</option>
            {customers.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}{c.balance_paise ? ` · owes ${formatPaise(c.balance_paise)}` : ""}</option>)}</Select></Field>
          <Field label="For invoice" hint="Leave on oldest first if it covers several"><Select value={f.invoice} onChange={(e) => setF({ ...f, invoice: e.target.value })}>
            <option value="">Oldest invoices first</option>{open.map((d) => <option key={d.id} value={d.id}>{d.number} · due {formatPaise(d.due_paise)}</option>)}</Select></Field>
          <Field label="Amount ₹"><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label="Date"><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Mode"><Select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>
          <Field label="UTR / cheque no."><Input value={f.ref} maxLength={60} onChange={(e) => setF({ ...f, ref: e.target.value })} /></Field>
        </div>
        <ErrorText error={error} />
        <Button disabled={busy} onClick={save}>Save payment</Button>
      </Card>
      <Card title="Payments received">
        {!rows ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">None yet.</p> : (
          <table className="table stack-sm">
            <thead><tr><th>Date</th><th>Customer</th><th>Invoice</th><th>Mode</th><th className="num">Amount</th></tr></thead>
            <tbody>{rows.map((p) => <tr key={p.id}><td>{day(p.paid_on)}</td><td>{p.customer_name}</td><td>{p.doc_number || "oldest first"}</td><td>{p.mode}{p.reference ? ` · ${p.reference}` : ""}</td><td className="num">{formatPaise(p.amount_paise)}</td></tr>)}</tbody>
          </table>)}
      </Card>
    </>
  );
}

type Sum = { taxable_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number };
interface G1Row extends Sum { number?: string; date?: string; customer?: string; gstin?: string; place_of_supply?: string; value_paise?: number; source?: string; gst_bp?: number; supply_type?: string; note_type?: string }
interface G1 { month: string; gstin: string | null; b2b: G1Row[]; b2cl: G1Row[]; b2cs: G1Row[]; cdnr: G1Row[]; cdnur: G1Row[]; hsn: (G1Row & { hsn: string; uqc: string; qty: number; description: string })[]; docs: { series: string; from: string; to: string; total: number; cancelled: number }[]; totals: Sum }
interface G3 { outward: Sum & { nil_rated_paise: number }; itc: Sum & { bills: number }; payable: { igst_paise: number; cgst_paise: number; sgst_paise: number; total_paise: number } }

function GstReturns() {
  const last = useMemo(() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); }, []);
  const [month, setMonth] = useState(last);
  const [gstins, setGstins] = useState<{ gstin: string; outlets: string[] }[]>([]);
  const [gstin, setGstin] = useState("");
  const [g1, setG1] = useState<G1 | null>(null);
  const [g3, setG3] = useState<G3 | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<{ gstin: string; outlets: string[] }[]>("/invoicing/gstins").then((g) => { setGstins(g); setGstin((v) => v || g[0]?.gstin || ""); }); }, []);
  useEffect(() => {
    if (gstins.length > 1 && !gstin) return;
    const qs = `month=${month}${gstin ? `&gstin=${gstin}` : ""}`;
    setG1(null); setG3(null); setErr(null);
    Promise.all([api<G1>(`/invoicing/gstr1?${qs}`), api<G3>(`/invoicing/gstr3b?${qs}`)]).then(([a, b]) => { setG1(a); setG3(b); })
      .catch((e) => setErr(e instanceof Error ? e.message : "Couldn't load"));
  }, [month, gstin, gstins.length]);
  const csv = () => {
    if (!g1) return;
    const cell = (x: unknown) => `"${String(x ?? "").replace(/"/g, '""')}"`;
    const r = (p?: number) => ((p || 0) / 100).toFixed(2);
    const out: string[] = [];
    const block = (title: string, head: string[], rows: unknown[][]) => { out.push(cell(title), head.map(cell).join(",")); rows.forEach((x) => out.push(x.map(cell).join(","))); out.push(""); };
    block("B2B", ["Invoice", "Date", "Customer", "GSTIN", "Place of supply", "Taxable", "CGST", "SGST", "IGST", "Invoice value", "From"], g1.b2b.map((x) => [x.number, x.date, x.customer, x.gstin, x.place_of_supply, r(x.taxable_paise), r(x.cgst_paise), r(x.sgst_paise), r(x.igst_paise), r(x.value_paise), x.source]));
    block("B2CL", ["Invoice", "Date", "Customer", "Place of supply", "Taxable", "IGST", "Invoice value"], g1.b2cl.map((x) => [x.number, x.date, x.customer, x.place_of_supply, r(x.taxable_paise), r(x.igst_paise), r(x.value_paise)]));
    block("B2CS", ["Place of supply", "Type", "Rate", "Taxable", "CGST", "SGST", "IGST"], g1.b2cs.map((x) => [x.place_of_supply, x.supply_type, (x.gst_bp || 0) / 100, r(x.taxable_paise), r(x.cgst_paise), r(x.sgst_paise), r(x.igst_paise)]));
    block("CDNR / CDNUR", ["Note", "Type", "Date", "Customer", "GSTIN", "Taxable", "CGST", "SGST", "IGST", "Value"], [...g1.cdnr, ...g1.cdnur].map((x) => [x.number, x.note_type, x.date, x.customer, x.gstin, r(x.taxable_paise), r(x.cgst_paise), r(x.sgst_paise), r(x.igst_paise), r(x.value_paise)]));
    block("HSN", ["HSN", "Description", "UQC", "Qty", "Rate", "Taxable", "CGST", "SGST", "IGST"], g1.hsn.map((x) => [x.hsn, x.description, x.uqc, x.qty, (x.gst_bp || 0) / 100, r(x.taxable_paise), r(x.cgst_paise), r(x.sgst_paise), r(x.igst_paise)]));
    block("Documents", ["Series", "From", "To", "Total", "Cancelled"], g1.docs.map((x) => [x.series, x.from, x.to, x.total, x.cancelled]));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([out.join("\n")], { type: "text/csv" }));
    a.download = `gstr1-${month}${g1.gstin ? "-" + g1.gstin : ""}.csv`; a.click();
  };
  const sumRow = (label: string, s: Sum, extra?: string) => (
    <tr><td>{label}{extra ? <span className="muted small"> · {extra}</span> : null}</td><td className="num">{formatPaise(s.taxable_paise)}</td><td className="num">{formatPaise(s.cgst_paise)}</td>
      <td className="num">{formatPaise(s.sgst_paise)}</td><td className="num">{formatPaise(s.igst_paise)}</td></tr>);
  const add = (rows: Sum[]): Sum => rows.reduce((a, x) => ({ taxable_paise: a.taxable_paise + x.taxable_paise, cgst_paise: a.cgst_paise + x.cgst_paise, sgst_paise: a.sgst_paise + x.sgst_paise, igst_paise: a.igst_paise + x.igst_paise }), { taxable_paise: 0, cgst_paise: 0, sgst_paise: 0, igst_paise: 0 });
  return (
    <>
      <div className="row wrap">
        <Input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" style={{ maxWidth: 190 }} />
        {gstins.length > 1 && <Select value={gstin} onChange={(e) => setGstin(e.target.value)} aria-label="GSTIN" style={{ maxWidth: 320 }}>
          {gstins.map((g) => <option key={g.gstin} value={g.gstin}>{g.gstin} · {g.outlets.join(", ")}</option>)}</Select>}
      </div>
      <ErrorText error={err} />
      {!g1 || !g3 ? (!err && <p className="muted">Loading…</p>) : (
        <>
          <Card title={`GSTR-1 · ${g1.gstin || "no GSTIN"}`} actions={<Button variant="ghost" onClick={csv}>Download CSV</Button>}>
            <p className="muted small">B2B invoices and POS bills of this GSTIN. POS bills without a buyer GSTIN go in B2CS by rate.</p>
            <table className="table stack-sm">
              <thead><tr><th>Section</th><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">IGST</th></tr></thead>
              <tbody>
                {sumRow("B2B (registered buyers)", add(g1.b2b), `${g1.b2b.length} invoices`)}
                {g1.b2cl.length > 0 && sumRow("B2CL (other state, over ₹2.5 lakh)", add(g1.b2cl), `${g1.b2cl.length}`)}
                {sumRow("B2CS (everyone else)", add(g1.b2cs))}
                {(g1.cdnr.length + g1.cdnur.length) > 0 && sumRow("Credit / debit notes", add([...g1.cdnr, ...g1.cdnur]), `${g1.cdnr.length + g1.cdnur.length}`)}
                <tr className="total"><td><strong>Net outward supply</strong></td><td className="num"><strong>{formatPaise(g1.totals.taxable_paise)}</strong></td>
                  <td className="num">{formatPaise(g1.totals.cgst_paise)}</td><td className="num">{formatPaise(g1.totals.sgst_paise)}</td><td className="num">{formatPaise(g1.totals.igst_paise)}</td></tr>
              </tbody>
            </table>
            {g1.docs.length > 0 && <p className="small muted">Documents: {g1.docs.map((d) => `${d.series} ${d.from}–${d.to} (${d.total}, ${d.cancelled} cancelled)`).join(" · ")}</p>}
          </Card>
          <Card title="GSTR-3B">
            <table className="table stack-sm">
              <thead><tr><th /><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">IGST</th></tr></thead>
              <tbody>
                {sumRow("3.1(a) Outward taxable supplies", g3.outward)}
                {g3.outward.nil_rated_paise > 0 && <tr><td>3.1(c) Nil rated / exempt</td><td className="num">{formatPaise(g3.outward.nil_rated_paise)}</td><td /><td /><td /></tr>}
                {sumRow("4(A) Input tax credit", g3.itc, `${g3.itc.bills} purchase bills with supplier GSTIN`)}
              </tbody>
            </table>
            <p><strong>Tax to pay in cash: {formatPaise(g3.payable.total_paise)}</strong> <span className="muted small">(IGST {formatPaise(g3.payable.igst_paise)} · CGST {formatPaise(g3.payable.cgst_paise)} · SGST {formatPaise(g3.payable.sgst_paise)})</span></p>
            <p className="muted small">A working figure for your CA: ITC is from purchase bills entered here; check it against GSTR-2B before filing.</p>
          </Card>
        </>)}
    </>
  );
}

function SettingsCard() {
  const [s, setS] = useState<{ prefixes: Record<string, string>; terms: string | null; notes: string | null; payment_terms_days: number; bank: Record<string, string>; brand_color: string | null } | null>(null);
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  useEffect(() => { api<typeof s>("/invoicing/settings").then(setS); }, []);
  if (!s) return <p className="muted">Loading…</p>;
  const save = () => run(async () => { setS(await api<typeof s>("/invoicing/settings", { method: "PUT", body: s })); setSaved(true); });
  const bank = (k: string) => (e: { target: { value: string } }) => setS({ ...s, bank: { ...s.bank, [k]: e.target.value } });
  return (
    <Card title="Invoice settings">
      <div className="grid-2">
        {(["invoice", "quote", "credit_note", "debit_note"] as DocType[]).map((t) => (
          <Field key={t} label={`${TYPE_LABEL[t]} prefix`}><Input value={s.prefixes[t] || ""} maxLength={8} onChange={(e) => setS({ ...s, prefixes: { ...s.prefixes, [t]: e.target.value.toUpperCase() } })} /></Field>))}
        <Field label="Customers pay in (days)" hint="For new customers"><Input inputMode="numeric" value={String(s.payment_terms_days)} onChange={(e) => setS({ ...s, payment_terms_days: Number(e.target.value) || 0 })} /></Field>
        <Field label="Colour on the invoice"><Input type="color" value={s.brand_color || "#0F766E"} onChange={(e) => setS({ ...s, brand_color: e.target.value })} /></Field>
        <Field label="Bank name"><Input value={s.bank.bank_name || ""} onChange={bank("bank_name")} /></Field>
        <Field label="Account name"><Input value={s.bank.account_name || ""} onChange={bank("account_name")} /></Field>
        <Field label="Account number"><Input value={s.bank.account_number || ""} onChange={bank("account_number")} /></Field>
        <Field label="IFSC"><Input value={s.bank.ifsc || ""} onChange={(e) => setS({ ...s, bank: { ...s.bank, ifsc: e.target.value.toUpperCase() } })} /></Field>
      </div>
      <Field label="Default notes"><textarea className="input" rows={2} value={s.notes || ""} onChange={(e) => setS({ ...s, notes: e.target.value })} /></Field>
      <Field label="Default terms"><textarea className="input" rows={3} value={s.terms || ""} onChange={(e) => setS({ ...s, terms: e.target.value })} /></Field>
      <p className="muted small">The UPI QR on invoices uses the UPI ID set on the outlet (Outlets). Numbers run per financial year: {s.prefixes.invoice}/26-27/0001.</p>
      <ErrorText error={error} />
      <Button disabled={busy} onClick={save}>{saved ? "Saved" : "Save"}</Button>
    </Card>
  );
}
