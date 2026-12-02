import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { formatPaise, inputToPaise, paiseToInput } from "../../money";
import { Button, Card, ErrorText, Field, Input, Select, useAction } from "../../ui";
import { type Brief, type Customer, type Doc, type DocType, GST_RATES, pct, today, TYPE_LABEL } from "./shared";

interface Outlet { id: string; name: string; gstin: string | null }
interface Row { description: string; hsn: string; qty: string; unit: string; rate: string; disc: string; gst: number }
interface Settings { terms: string | null; notes: string | null; payment_terms_days: number; states: Record<string, string> }
const blank = (): Row => ({ description: "", hsn: "", qty: "1", unit: "nos", rate: "", disc: "", gst: 1800 });
const num = (s: string) => { const n = parseFloat(s); return Number.isFinite(n) ? n : 0; };
const bp = (s: string) => Math.round(num(s) * 100);

/** Make or change a draft invoice, quote, credit note or debit note. The server works out the exact GST; the
 *  totals here are a live preview of the same maths. */
export default function DocEditor({ docType, doc, customers, presetCustomer, presetAgainst, onSaved, onCancel, onCustomerAdded }: {
  docType: DocType; doc: Doc | null; customers: Customer[]; presetCustomer?: string; presetAgainst?: string;
  onSaved: (d: Doc) => void; onCancel: () => void; onCustomerAdded: (c: Customer) => void;
}) {
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [outletId, setOutletId] = useState(doc?.outlet_id || "");
  const [customerId, setCustomerId] = useState(doc?.customer_id || presetCustomer || "");
  const [date, setDate] = useState(doc?.doc_date || today());
  const [due, setDue] = useState(doc?.due_date && docType !== "quote" ? doc.due_date : "");
  const [po, setPo] = useState(doc?.po_number || "");
  const [poDate, setPoDate] = useState(doc?.po_date || "");
  const [pos, setPos] = useState(doc?.place_of_supply || "");
  const [against, setAgainst] = useState(doc?.against_id || presetAgainst || "");
  const [rows, setRows] = useState<Row[]>(doc ? doc.lines.map((l) => ({ description: l.description, hsn: l.hsn || "", qty: String(l.qty), unit: l.unit || "nos",
    rate: paiseToInput(l.rate_paise), disc: l.discount_bp ? String(l.discount_bp / 100) : "", gst: l.gst_bp })) : [blank()]);
  const [disc, setDisc] = useState(doc?.discount_bp ? String(doc.discount_bp / 100) : "");
  const [ship, setShip] = useState(doc?.shipping_paise ? paiseToInput(doc.shipping_paise) : "");
  const [other, setOther] = useState(doc?.other_paise ? paiseToInput(doc.other_paise) : "");
  const [tds, setTds] = useState(doc?.tds_bp ? String(doc.tds_bp / 100) : "");
  const [tdsSec, setTdsSec] = useState(doc?.tds_section || "");
  const [tcs, setTcs] = useState(doc?.tcs_bp ? String(doc.tcs_bp / 100) : "");
  const [tcsSec, setTcsSec] = useState(doc?.tcs_section || "");
  const [notes, setNotes] = useState(doc?.notes ?? "");
  const [terms, setTerms] = useState(doc?.terms ?? "");
  const [suggest, setSuggest] = useState<{ description: string; hsn: string | null; unit: string | null; rate_paise: number; gst_bp: number }[]>([]);
  const [invoices, setInvoices] = useState<Brief[]>([]);
  const [newCust, setNewCust] = useState<{ name: string; gstin: string; phone: string } | null>(null);
  const { busy, error, run } = useAction();

  useEffect(() => {
    api<Outlet[]>("/tenant/outlets").then((o) => { setOutlets(o); setOutletId((v) => v || o.find((x) => x.gstin)?.id || o[0]?.id || ""); });
    api<Settings>("/invoicing/settings").then((s) => { setSettings(s); if (!doc) { setNotes((n) => n || s.notes || ""); setTerms((t) => t || s.terms || ""); } });
    api<typeof suggest>("/invoicing/items").then(setSuggest).catch(() => undefined);
  }, [doc]);
  useEffect(() => {
    if ((docType === "credit_note" || docType === "debit_note") && customerId)
      api<Brief[]>(`/invoicing/docs?doc_type=invoice&customer_id=${customerId}`).then((l) => setInvoices(l.filter((d) => d.number && d.status !== "cancelled")));
  }, [docType, customerId]);

  const cust = customers.find((c) => c.id === customerId);
  const sellerState = (outlets.find((o) => o.id === outletId)?.gstin || "").slice(0, 2);
  const place = pos || cust?.state_code || sellerState;
  const intra = !sellerState || !place || sellerState === place;
  const preview = useMemo(() => {
    const ls = rows.map((r) => { const g = Math.round(num(r.qty) * (inputToPaise(r.rate) ?? 0)); return { t: g - Math.round(g * bp(r.disc) / 10000), gst: r.gst }; });
    const sub = ls.reduce((a, l) => a + l.t, 0);
    const d = Math.round(sub * bp(disc) / 10000);
    const tax = ls.reduce((a, l) => a + Math.round((sub ? l.t - d * l.t / sub : 0) * l.gst / 10000), 0);
    const raw = sub - d + tax + (inputToPaise(ship) ?? 0) + (inputToPaise(other) ?? 0);
    return { sub, d, tax, total: Math.floor(raw / 100 + 0.5) * 100 };
  }, [rows, disc, ship, other]);

  const setRow = (i: number, p: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const pick = (i: number, text: string) => {
    const s = suggest.find((x) => x.description.toLowerCase() === text.toLowerCase());
    setRow(i, s ? { description: s.description, hsn: s.hsn || "", unit: s.unit || "nos", rate: paiseToInput(s.rate_paise), gst: s.gst_bp } : { description: text });
  };
  const addCustomer = () => run(async () => {
    const c = await api<Customer>("/invoicing/customers", { body: { name: newCust!.name, gstin: newCust!.gstin || null, phone: newCust!.phone || null } });
    onCustomerAdded(c); setCustomerId(c.id); setNewCust(null);
  });
  const save = () => run(async () => {
    const lines = rows.filter((r) => r.description.trim() && num(r.qty) > 0).map((r) => ({ description: r.description.trim(), hsn: r.hsn.trim() || null,
      qty: num(r.qty), unit: r.unit.trim() || "nos", rate_paise: inputToPaise(r.rate) ?? 0, discount_bp: bp(r.disc), gst_bp: r.gst }));
    if (!lines.length) throw new Error("Add at least one line with a quantity");
    if (!customerId) throw new Error("Pick the customer");
    if (!outletId) throw new Error("Add an outlet with its GSTIN first (Settings › Outlets)");
    const body = { doc_type: docType, outlet_id: outletId, customer_id: customerId, doc_date: date, due_date: due || null, po_number: po || null,
      po_date: poDate || null, place_of_supply: pos || null, lines, discount_bp: bp(disc), shipping_paise: inputToPaise(ship) ?? 0,
      other_paise: inputToPaise(other) ?? 0, tds_bp: bp(tds), tds_section: tdsSec || null, tcs_bp: bp(tcs), tcs_section: tcsSec || null,
      notes: notes || null, terms: terms || null, against_id: against || null };
    onSaved(await api<Doc>(doc ? `/invoicing/docs/${doc.id}` : "/invoicing/docs", doc ? { method: "PUT", body } : { body }));
  });

  return (
    <div className="stack">
      <h1>{doc ? `Edit ${TYPE_LABEL[docType].toLowerCase()}` : `New ${TYPE_LABEL[docType].toLowerCase()}`}</h1>
      <Card title="Customer">
        <div className="grid-2">
          <Field label="Customer">
            <Select value={customerId} onChange={(e) => (e.target.value === "+" ? setNewCust({ name: "", gstin: "", phone: "" }) : setCustomerId(e.target.value))}>
              <option value="">Pick a customer…</option>
              {customers.filter((c) => c.active || c.id === customerId).map((c) => <option key={c.id} value={c.id}>{c.name}{c.gstin ? ` · ${c.gstin}` : ""}</option>)}
              <option value="+">+ New customer</option>
            </Select>
          </Field>
          {outlets.length > 1 && (
            <Field label="Billed from" hint="The outlet whose GSTIN goes on the invoice">
              <Select value={outletId} onChange={(e) => setOutletId(e.target.value)}>
                {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}{o.gstin ? ` · ${o.gstin}` : " · no GSTIN"}</option>)}
              </Select>
            </Field>)}
        </div>
        {newCust && (
          <div className="row wrap">
            <Input placeholder="Business name" value={newCust.name} onChange={(e) => setNewCust({ ...newCust, name: e.target.value })} aria-label="New customer name" />
            <Input placeholder="GSTIN (if registered)" value={newCust.gstin} maxLength={15} onChange={(e) => setNewCust({ ...newCust, gstin: e.target.value.toUpperCase() })} aria-label="GSTIN" />
            <Input placeholder="Mobile" inputMode="tel" value={newCust.phone} onChange={(e) => setNewCust({ ...newCust, phone: e.target.value })} aria-label="Mobile" />
            <Button disabled={busy || !newCust.name.trim()} onClick={addCustomer}>Add</Button>
            <Button variant="ghost" onClick={() => setNewCust(null)}>Cancel</Button>
          </div>)}
        {cust && <p className="muted small">{cust.gstin ? `GSTIN ${cust.gstin} · ` : "Unregistered · "}{cust.state || "state not set"} · {intra ? "CGST + SGST" : "IGST (other state)"}</p>}
        {!outlets.find((o) => o.id === outletId)?.gstin && outlets.length > 0 && <p className="banner warn small">This outlet has no GSTIN. Add it under Outlets so it prints on the invoice.</p>}
      </Card>
      <Card title="Details">
        <div className="grid-2">
          <Field label="Date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          {docType !== "credit_note" && <Field label={docType === "quote" ? "Valid till" : "Due date"} hint={docType === "quote" ? "15 days if left empty" : `Customer's terms (${cust?.payment_terms_days ?? settings?.payment_terms_days ?? 30} days) if left empty`}>
            <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>}
          {(docType === "credit_note" || docType === "debit_note") && (
            <Field label="Against invoice">
              <Select value={against} onChange={(e) => setAgainst(e.target.value)}>
                <option value="">Not for one invoice</option>
                {invoices.map((d) => <option key={d.id} value={d.id}>{d.number} · {formatPaise(d.total_paise)}</option>)}
              </Select>
            </Field>)}
          {docType !== "credit_note" && <Field label="Customer's PO number"><Input value={po} maxLength={40} onChange={(e) => setPo(e.target.value)} /></Field>}
          {po && <Field label="PO date"><Input type="date" value={poDate} onChange={(e) => setPoDate(e.target.value)} /></Field>}
          <Field label="Place of supply" hint="From the customer's state if left empty">
            <Select value={pos} onChange={(e) => setPos(e.target.value)}>
              <option value="">{place ? `${settings?.states[place] || place} (automatic)` : "Automatic"}</option>
              {Object.entries(settings?.states || {}).map(([k, v]) => <option key={k} value={k}>{k} · {v}</option>)}
            </Select>
          </Field>
        </div>
      </Card>
      <Card title="Items">
        <datalist id="inv-items">{suggest.map((s) => <option key={s.description} value={s.description} />)}</datalist>
        <div className="inv-lines">
          {rows.map((r, i) => (
            <div key={i} className="inv-line">
              <Input className="input inv-desc" list="inv-items" placeholder="Item or service" value={r.description} onChange={(e) => pick(i, e.target.value)} aria-label={`Line ${i + 1} item`} />
              <Input placeholder="HSN" value={r.hsn} maxLength={8} onChange={(e) => setRow(i, { hsn: e.target.value })} aria-label="HSN" />
              <Input inputMode="decimal" placeholder="Qty" value={r.qty} onChange={(e) => setRow(i, { qty: e.target.value })} aria-label="Quantity" />
              <Input placeholder="Unit" value={r.unit} maxLength={10} onChange={(e) => setRow(i, { unit: e.target.value })} aria-label="Unit" />
              <Input inputMode="decimal" placeholder="Rate ₹" value={r.rate} onChange={(e) => setRow(i, { rate: e.target.value })} aria-label="Rate" />
              <Input inputMode="decimal" placeholder="Disc %" value={r.disc} onChange={(e) => setRow(i, { disc: e.target.value })} aria-label="Discount %" />
              <Select value={r.gst} onChange={(e) => setRow(i, { gst: Number(e.target.value) })} aria-label="GST rate">
                {GST_RATES.map((g) => <option key={g} value={g}>GST {pct(g)}</option>)}
              </Select>
              <span className="num inv-amt">{formatPaise(Math.round(num(r.qty) * (inputToPaise(r.rate) ?? 0)))}</span>
              <Button variant="ghost" disabled={rows.length === 1} onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`}>✕</Button>
            </div>))}
        </div>
        <Button variant="ghost" onClick={() => setRows([...rows, blank()])}>+ Add line</Button>
        <div className="grid-2">
          <Field label="Overall discount %"><Input inputMode="decimal" value={disc} onChange={(e) => setDisc(e.target.value)} /></Field>
          <Field label="Shipping ₹"><Input inputMode="decimal" value={ship} onChange={(e) => setShip(e.target.value)} /></Field>
          <Field label="Other charges ₹"><Input inputMode="decimal" value={other} onChange={(e) => setOther(e.target.value)} /></Field>
        </div>
        {docType === "invoice" && (
          <details>
            <summary className="small">TDS / TCS</summary>
            <div className="grid-2">
              <Field label="TDS the customer deducts %" hint="On the value before GST, e.g. 194C 1% or 2%, 194J 10%"><Input inputMode="decimal" value={tds} onChange={(e) => setTds(e.target.value)} /></Field>
              <Field label="TDS section"><Input value={tdsSec} maxLength={12} placeholder="194C" onChange={(e) => setTdsSec(e.target.value)} /></Field>
              <Field label="TCS you collect %" hint="On the value with GST, e.g. 206C(1H)"><Input inputMode="decimal" value={tcs} onChange={(e) => setTcs(e.target.value)} /></Field>
              <Field label="TCS section"><Input value={tcsSec} maxLength={12} onChange={(e) => setTcsSec(e.target.value)} /></Field>
            </div>
          </details>)}
        <table className="table">
          <tbody>
            <tr><td>Taxable</td><td className="num">{formatPaise(preview.sub - preview.d)}</td></tr>
            <tr><td>GST ({intra ? "CGST + SGST" : "IGST"})</td><td className="num">{formatPaise(preview.tax)}</td></tr>
            <tr className="total"><td><strong>Total (about)</strong></td><td className="num"><strong>{formatPaise(preview.total)}</strong></td></tr>
          </tbody>
        </table>
      </Card>
      <Card title="Notes and terms">
        <Field label="Notes for the customer"><textarea className="input" rows={2} value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} /></Field>
        <Field label="Terms"><textarea className="input" rows={3} value={terms} maxLength={2000} onChange={(e) => setTerms(e.target.value)} /></Field>
      </Card>
      <ErrorText error={error} />
      <div className="row wrap">
        <Button disabled={busy} onClick={save}>{busy ? "Saving…" : "Save draft"}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
