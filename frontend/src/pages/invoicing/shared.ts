import QRCode from "qrcode";
import { formatPaise } from "../../money";
import { inWords } from "../../words";

export interface Line {
  description: string; hsn?: string | null; qty: number; unit?: string; rate_paise: number; discount_bp?: number; gst_bp: number;
  gross_paise?: number; line_discount_paise?: number; taxable_paise?: number; cgst_paise?: number; sgst_paise?: number; igst_paise?: number; total_paise?: number;
}
export interface Brief {
  id: string; doc_type: DocType; type_label: string; number: string | null; doc_date: string; due_date: string | null; customer_id: string;
  customer_name: string; customer_gstin: string | null; total_paise: number; receivable_paise: number; paid_paise: number; due_paise: number;
  status: string; overdue_days: number; outlet_id: string;
}
export interface Party {
  name: string; gstin?: string | null; pan?: string | null; address?: string | null; city?: string | null; state_code?: string | null; state?: string;
  pincode?: string | null; phone?: string | null; email?: string | null; shipping_address?: string | null; outlet?: string; fssai?: string | null;
  upi_vpa?: string | null; upi_payee_name?: string | null;
}
export interface Doc extends Brief {
  customer: Party; seller: Party; po_number: string | null; po_date: string | null; place_of_supply: string | null; place_of_supply_name: string;
  supply_type: string; lines: Line[]; subtotal_paise: number; discount_bp: number; discount_paise: number; taxable_paise: number;
  shipping_paise: number; other_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number; round_off_paise: number;
  tds_bp: number; tds_section: string | null; tds_paise: number; tcs_bp: number; tcs_section: string | null; tcs_paise: number;
  notes: string | null; terms: string | null; against_id: string | null; against_number: string | null; converted_to_id: string | null;
  cancel_reason: string | null; gst_by_rate: { gst_bp: number; taxable_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number }[];
  bank: Record<string, string>; brand_color: string | null;
}
export interface Customer {
  id: string; name: string; gstin: string | null; pan: string | null; email: string | null; phone: string | null; address: string | null;
  city: string | null; state_code: string | null; state: string; pincode: string | null; shipping_address: string | null;
  payment_terms_days: number; credit_limit_paise: number | null; opening_paise: number; opening_on: string | null; tags: string[];
  notes: string | null; active: boolean; balance_paise?: number; overdue_paise?: number; invoiced_paise?: number;
}
export interface Pay { id: string; customer_id: string; customer_name?: string; doc_id: string | null; doc_number: string | null; amount_paise: number; paid_on: string; mode: string; reference: string | null; notes: string | null }
export type DocType = "invoice" | "quote" | "credit_note" | "debit_note";

export const TYPE_LABEL: Record<DocType, string> = { invoice: "Tax invoice", quote: "Quotation", credit_note: "Credit note", debit_note: "Debit note" };
export const STATUS_LABEL: Record<string, string> = { draft: "Draft", issued: "Issued", partial: "Part paid", paid: "Paid", cancelled: "Cancelled", converted: "Turned into invoice" };
export const MODES = [["upi", "UPI"], ["bank", "Bank transfer"], ["cash", "Cash"], ["cheque", "Cheque"], ["card", "Card"], ["other", "Other"]] as const;
export const GST_RATES = [0, 500, 1200, 1800, 2800];

export const day = (d: string | null) => (d ? new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "");
export const today = () => { const d = new Date(Date.now() + 5.5 * 3600e3); return d.toISOString().slice(0, 10); };
export const pct = (bp: number) => `${bp / 100}%`;
const esc = (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** A UPI QR that opens the customer's UPI app with the amount filled in. */
export async function upiQr(d: Doc): Promise<string | null> {
  const due = d.doc_type === "quote" ? d.total_paise : Math.max(0, d.receivable_paise - d.paid_paise);
  if (!d.seller.upi_vpa || due <= 0 || d.doc_type === "credit_note" || d.status === "cancelled") return null;
  const uri = `upi://pay?pa=${encodeURIComponent(d.seller.upi_vpa)}&pn=${encodeURIComponent(d.seller.upi_payee_name || d.seller.name)}`
    + `&am=${(due / 100).toFixed(2)}&cu=INR&tn=${encodeURIComponent(d.number || "Invoice")}`;
  return QRCode.toDataURL(uri, { width: 220, margin: 1, errorCorrectionLevel: "M" });
}

/** The printed invoice / quote / note: GST tax invoice layout with HSN, rate-wise GST, amount in words, bank and UPI. */
export function docHtml(d: Doc, qr: string | null): string {
  const c = d.brand_color || "#0F766E";
  const inter = d.supply_type === "inter";
  const title = d.doc_type === "invoice" ? "TAX INVOICE" : TYPE_LABEL[d.doc_type].toUpperCase();
  const addr = (p: Party) => [p.address, [p.city, p.state, p.pincode].filter(Boolean).join(", ")].filter(Boolean).map(esc).join("<br>");
  const rows = d.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.description)}</td><td>${esc(l.hsn || "")}</td><td class="n">${l.qty} ${esc(l.unit || "")}</td>
    <td class="n">${formatPaise(l.rate_paise)}</td><td class="n">${l.discount_bp ? pct(l.discount_bp) : ""}</td><td class="n">${formatPaise(l.taxable_paise || 0)}</td>
    <td class="n">${pct(l.gst_bp)}</td><td class="n">${formatPaise(l.total_paise || 0)}</td></tr>`).join("");
  const tr = (label: string, v: number, strong = false) => (v || strong ? `<tr${strong ? ' class="grand"' : ""}><td>${label}</td><td class="n">${formatPaise(v)}</td></tr>` : "");
  const totals = [tr("Sub-total", d.subtotal_paise), d.discount_paise ? tr(`Discount (${pct(d.discount_bp)})`, -d.discount_paise) : "", tr("Taxable value", d.taxable_paise),
    inter ? tr("IGST", d.igst_paise) : tr("CGST", d.cgst_paise) + tr("SGST", d.sgst_paise), tr("Shipping", d.shipping_paise), tr("Other charges", d.other_paise),
    tr("Round off", d.round_off_paise), tr("Total", d.total_paise, true),
    d.tcs_paise ? tr(`TCS ${pct(d.tcs_bp)}${d.tcs_section ? " u/s " + esc(d.tcs_section) : ""}`, d.tcs_paise) : "",
    d.tds_paise ? tr(`Less TDS ${pct(d.tds_bp)}${d.tds_section ? " u/s " + esc(d.tds_section) : ""}`, -d.tds_paise) : "",
    d.tds_paise || d.tcs_paise ? tr("Amount to pay", d.receivable_paise, true) : ""].join("");
  const gst = d.gst_by_rate.map((g) => `<tr><td>${pct(g.gst_bp)}</td><td class="n">${formatPaise(g.taxable_paise)}</td>${inter ? `<td class="n">${formatPaise(g.igst_paise)}</td>`
    : `<td class="n">${formatPaise(g.cgst_paise)}</td><td class="n">${formatPaise(g.sgst_paise)}</td>`}</tr>`).join("");
  const b = d.bank || {};
  const bank = b.account_number ? `<div><b>Bank</b><br>${esc(b.account_name || d.seller.name)}<br>${esc(b.bank_name || "")} ${esc(b.branch || "")}<br>A/c ${esc(b.account_number)} · IFSC ${esc(b.ifsc || "")}</div>` : "";
  return `<article class="inv" style="--c:${esc(c)}">
  <header><div><h1>${esc(d.seller.name)}</h1><p>${addr(d.seller)}${d.seller.phone ? "<br>Ph " + esc(d.seller.phone) : ""}</p>
    ${d.seller.gstin ? `<p><b>GSTIN</b> ${esc(d.seller.gstin)}</p>` : ""}${d.seller.fssai ? `<p>FSSAI ${esc(d.seller.fssai)}</p>` : ""}</div>
    <div class="t"><h2>${title}</h2>${d.status === "cancelled" ? '<p class="void">CANCELLED</p>' : d.status === "draft" ? '<p class="void">DRAFT</p>' : ""}
    <p><b>No.</b> ${esc(d.number || "—")}<br><b>Date</b> ${day(d.doc_date)}${d.due_date && d.doc_type !== "credit_note" ? `<br><b>${d.doc_type === "quote" ? "Valid till" : "Due"}</b> ${day(d.due_date)}` : ""}
    ${d.po_number ? `<br><b>PO</b> ${esc(d.po_number)}${d.po_date ? " · " + day(d.po_date) : ""}` : ""}${d.against_number ? `<br><b>Against</b> ${esc(d.against_number)}` : ""}
    <br><b>Place of supply</b> ${esc(d.place_of_supply_name || d.place_of_supply || "")}${d.place_of_supply ? ` (${esc(d.place_of_supply)})` : ""}</p></div></header>
  <section class="parties"><div><h3>Bill to</h3><p><b>${esc(d.customer.name)}</b><br>${addr(d.customer)}</p>${d.customer.gstin ? `<p><b>GSTIN</b> ${esc(d.customer.gstin)}</p>` : ""}</div>
    ${d.customer.shipping_address ? `<div><h3>Ship to</h3><p>${esc(d.customer.shipping_address)}</p></div>` : ""}</section>
  <div class="scroll"><table class="lines"><thead><tr><th>#</th><th>Item</th><th>HSN/SAC</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Disc</th><th class="n">Taxable</th><th class="n">GST</th><th class="n">Amount</th></tr></thead><tbody>${rows}</tbody></table></div>
  <section class="foot"><div class="left"><p><b>Amount in words:</b> ${inWords(d.doc_type === "invoice" ? d.receivable_paise : d.total_paise)}</p>
    <table class="gst"><thead><tr><th>GST rate</th><th class="n">Taxable</th>${inter ? '<th class="n">IGST</th>' : '<th class="n">CGST</th><th class="n">SGST</th>'}</tr></thead><tbody>${gst}</tbody></table>
    <div class="pay">${bank}${qr ? `<div class="qr"><img src="${qr}" alt="UPI QR"><span>Scan to pay by UPI</span></div>` : ""}</div>
    ${d.notes ? `<p><b>Notes</b><br>${esc(d.notes).replace(/\n/g, "<br>")}</p>` : ""}${d.terms ? `<p class="terms"><b>Terms</b><br>${esc(d.terms).replace(/\n/g, "<br>")}</p>` : ""}</div>
    <div class="right"><table class="tot">${totals}</table><p class="sign">For ${esc(d.seller.name)}<br><br><br>Authorised signatory</p></div></section>
  ${d.status === "cancelled" && d.cancel_reason ? `<p class="void">Cancelled: ${esc(d.cancel_reason)}</p>` : ""}
</article>`;
}

export const DOC_CSS = `.inv{max-width:800px;margin:16px auto;padding:24px;background:#fff;color:#111;font:13px/1.45 system-ui,sans-serif;border-top:6px solid var(--c)}
.inv header{display:flex;justify-content:space-between;gap:16px;border-bottom:1px solid #ddd;padding-bottom:12px}.inv h1{margin:0;font-size:22px;color:var(--c)}
.inv h2{margin:0;font-size:18px;letter-spacing:.06em;color:var(--c)}.inv .t{text-align:right}.inv p{margin:4px 0}.inv h3{margin:0 0 4px;font-size:11px;text-transform:uppercase;color:#666}
.inv .parties{display:flex;gap:24px;margin:12px 0}.inv .parties>div{flex:1}.inv table{width:100%;border-collapse:collapse}
.inv .lines th{background:var(--c);color:#fff;font-weight:600;padding:6px;text-align:left;font-size:12px}.inv .lines td{padding:6px;border-bottom:1px solid #eee;vertical-align:top}
.inv .scroll{overflow-x:auto}.inv .lines{min-width:560px}.inv .n{text-align:right;font-variant-numeric:tabular-nums}.inv .foot{display:flex;gap:24px;margin-top:12px}.inv .left{flex:1.4}.inv .right{flex:1}
.inv .tot td{padding:4px 6px}.inv .tot .grand td{font-weight:700;font-size:15px;border-top:2px solid #111}.inv .gst{margin:8px 0;font-size:12px}
.inv .gst th,.inv .gst td{border:1px solid #ddd;padding:3px 6px}.inv .pay{display:flex;gap:16px;align-items:flex-start;margin:8px 0}.inv .qr{text-align:center;font-size:11px}
.inv .qr img{width:120px;height:120px;display:block}.inv .sign{text-align:right;margin-top:24px}.inv .void{color:#b91c1c;font-weight:700}.inv .terms{font-size:11px;color:#444}
@media (max-width:640px){.inv{padding:12px}.inv header,.inv .foot,.inv .parties{flex-direction:column}.inv .t{text-align:left}.inv .lines{font-size:11px}}
@media print{body{margin:0}.inv{margin:0 auto;border-top-width:6px}.noprint{display:none}}`;

export async function printDoc(d: Doc) {
  const qr = await upiQr(d);
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.number || TYPE_LABEL[d.doc_type])}</title><style>body{background:#f3f4f6;margin:0}${DOC_CSS}</style></head>
    <body><p class="noprint" style="text-align:center"><button onclick="print()" style="padding:8px 16px;margin:12px">Print / Save as PDF</button></p>${docHtml(d, qr)}</body></html>`);
  w.document.close();
}
