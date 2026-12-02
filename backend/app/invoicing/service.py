"""B2B invoicing: GST maths, numbering and what each invoice still owes (from Ease My Bill's invoicing/service.py)."""
from __future__ import annotations

import math
import secrets
import uuid
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import InvCounter, InvCustomer, InvDoc, InvPayment, InvSettings

PREFIX = {"invoice": "INV", "quote": "QT", "credit_note": "CN", "debit_note": "DN"}
LABEL = {"invoice": "Tax invoice", "quote": "Quotation", "credit_note": "Credit note", "debit_note": "Debit note"}
COUNTS = ("issued", "partial", "paid")           # documents that are real (not draft, cancelled or a converted quote)

STATES = {"01": "Jammu & Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana",
          "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh",
          "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
          "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra & Nagar Haveli and Daman & Diu",
          "27": "Maharashtra", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
          "35": "Andaman & Nicobar", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory"}


def fy_of(d: date) -> str:
    """Indian financial year: 15 Nov 2026 → 26-27."""
    start = d.year if d.month >= 4 else d.year - 1
    return f"{str(start)[-2:]}-{str(start + 1)[-2:]}"


def state_of(gstin: str | None, fallback: str | None = None) -> str | None:
    g = (gstin or "").strip()
    return g[:2] if len(g) >= 2 and g[:2].isdigit() else fallback


def _r(x: float) -> int:
    """Round half up (₹0.50 → ₹1), as bills in India are rounded, not Python's half-to-even."""
    return int(math.floor(x + 0.5)) if x >= 0 else -int(math.floor(-x + 0.5))


def compute(lines: list[dict], discount_bp: int, shipping: int, other: int, tds_bp: int, tcs_bp: int, intra: bool) -> dict:
    """Line amounts and totals. The overall discount is spread over the lines before GST, so GST is charged on what
    the customer really pays for each line (and GSTR-1 rate-wise figures stay right)."""
    out_lines = []
    for ln in lines:
        qty = float(ln.get("qty") or 0)
        rate = int(ln.get("rate_paise") or 0)
        gross = _r(qty * rate)
        ldisc = _r(gross * int(ln.get("discount_bp") or 0) / 10000)
        out_lines.append({**ln, "qty": qty, "rate_paise": rate, "gross_paise": gross, "line_discount_paise": ldisc,
                          "taxable_paise": gross - ldisc, "gst_bp": int(ln.get("gst_bp") or 0)})
    subtotal = sum(x["taxable_paise"] for x in out_lines)
    discount = _r(subtotal * max(0, min(10000, discount_bp)) / 10000)
    left, cg, sg, ig = discount, 0, 0, 0
    for i, x in enumerate(out_lines):
        share = left if i == len(out_lines) - 1 else (_r(discount * x["taxable_paise"] / subtotal) if subtotal else 0)
        left -= share
        t = x["taxable_paise"] - share
        x["taxable_paise"] = t
        if intra:
            half = _r(t * x["gst_bp"] / 20000)
            x["cgst_paise"], x["sgst_paise"], x["igst_paise"] = half, half, 0
        else:
            x["cgst_paise"], x["sgst_paise"], x["igst_paise"] = 0, 0, _r(t * x["gst_bp"] / 10000)
        x["total_paise"] = t + x["cgst_paise"] + x["sgst_paise"] + x["igst_paise"]
        cg, sg, ig = cg + x["cgst_paise"], sg + x["sgst_paise"], ig + x["igst_paise"]
    taxable = subtotal - discount
    raw = taxable + cg + sg + ig + shipping + other
    total = _r(raw / 100) * 100                    # to the nearest rupee
    tds = _r(taxable * tds_bp / 10000)             # TDS on the value before GST (s.194)
    tcs = _r(total * tcs_bp / 10000)               # TCS on the value with GST (s.206C)
    return {"lines": out_lines, "subtotal_paise": subtotal, "discount_paise": discount, "taxable_paise": taxable,
            "cgst_paise": cg, "sgst_paise": sg, "igst_paise": ig, "round_off_paise": total - raw, "total_paise": total,
            "tds_paise": tds, "tcs_paise": tcs, "receivable_paise": total - tds + tcs}


def settings(db: Session, tenant_id: uuid.UUID) -> InvSettings:
    s = db.get(InvSettings, tenant_id)
    if s is None:
        s = InvSettings(tenant_id=tenant_id, prefixes={}, payment_terms_days=30)
        db.add(s)
        db.flush()
    return s


def next_number(db: Session, tenant_id: uuid.UUID, doc: InvDoc, series_suffix: str = "") -> None:
    """The next number in the document's series for its financial year, safe when two people issue at once."""
    s = settings(db, tenant_id)
    prefix = ((s.prefixes or {}).get(doc.doc_type) or PREFIX[doc.doc_type]).strip().upper()
    series = prefix + (f"-{series_suffix}" if series_suffix else "")
    fy = fy_of(doc.doc_date)
    c = db.scalar(select(InvCounter).where(InvCounter.series == series, InvCounter.fy == fy).with_for_update())
    if c is None:
        c = InvCounter(tenant_id=tenant_id, series=series, fy=fy, last=0)
        db.add(c)
        db.flush()
    c.last += 1
    doc.number, doc.fy = f"{series}/{fy}/{c.last:04d}", fy


def snapshot(c: InvCustomer) -> dict:
    return {"name": c.name, "gstin": c.gstin, "pan": c.pan, "address": c.address, "city": c.city, "state_code": c.state_code,
            "state": STATES.get(c.state_code or "", ""), "pincode": c.pincode, "phone": c.phone, "email": c.email,
            "shipping_address": c.shipping_address}


def seller_of(outlet, tenant) -> dict:
    sc = state_of(outlet.gstin, outlet.state_code)
    return {"name": tenant.name, "outlet": outlet.name, "gstin": outlet.gstin, "fssai": outlet.fssai, "address": outlet.address,
            "phone": outlet.phone, "state_code": sc, "state": STATES.get(sc or "", ""), "upi_vpa": outlet.upi_vpa,
            "upi_payee_name": outlet.upi_payee_name or tenant.name}


def share_key(doc: InvDoc) -> str:
    if not doc.share_key:
        doc.share_key = secrets.token_urlsafe(9)[:12]
    return doc.share_key


def settle(db: Session, customer_id: uuid.UUID) -> dict:
    """Set every open invoice's paid amount and status from the customer's payments and credit notes.
    Payments and credit notes for a particular invoice go to it first; the rest pay the oldest invoices first.
    Returns the customer's balance: + they owe us, - they have paid ahead."""
    docs = list(db.scalars(select(InvDoc).where(InvDoc.customer_id == customer_id, InvDoc.status.in_(COUNTS))
                           .order_by(InvDoc.doc_date, InvDoc.number)))
    owing = [d for d in docs if d.doc_type in ("invoice", "debit_note")]
    credits: list[tuple[uuid.UUID | None, int]] = [(p.doc_id, p.amount_paise) for p in db.scalars(
        select(InvPayment).where(InvPayment.customer_id == customer_id).order_by(InvPayment.paid_on, InvPayment.created_at))]
    credits += [(d.against_id, d.total_paise) for d in docs if d.doc_type == "credit_note"]
    paid = {d.id: 0 for d in owing}
    due = {d.id: d.receivable_paise for d in owing}
    loose = 0
    for target, amt in credits:
        if target in due:
            take = min(amt, due[target] - paid[target])
            paid[target] += take
            amt -= take
        loose += amt
    for d in owing:
        take = min(loose, due[d.id] - paid[d.id])
        paid[d.id] += take
        loose -= take
    for d in owing:
        d.paid_paise = paid[d.id]
        d.status = "paid" if paid[d.id] >= due[d.id] else ("partial" if paid[d.id] > 0 else "issued")
    c = db.get(InvCustomer, customer_id)
    opening = c.opening_paise if c else 0
    return {"balance_paise": opening + sum(due[d.id] - paid[d.id] for d in owing) - loose, "advance_paise": loose}


def overdue_days(d: InvDoc, today: date) -> int:
    return max(0, (today - (d.due_date or d.doc_date)).days)


def bucket(days: int) -> str:
    return "current" if days <= 0 else "1-30" if days <= 30 else "31-60" if days <= 60 else "61-90" if days <= 90 else "90+"


def today_ist() -> date:
    return (datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)).date()


def not_found(what: str = "Document") -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, f"{what} not found")
