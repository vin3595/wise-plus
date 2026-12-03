"""wise-plus: B2B invoicing API (from Ease My Bill's invoicing/routes.py).

Business customers, GST invoices / quotes / credit notes / debit notes (draft → issued → paid, cancel keeps the
number), payments, receivables and aging, sales trend, and GSTR-1 / GSTR-3B for a month. GSTR figures include the
POS bills of the same GSTIN, and GSTR-3B input tax credit comes from purchase bills with the supplier's GSTIN."""
from __future__ import annotations

import re
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..core.permissions import Perm
from ..deps import Auth, get_db, require
from ..models import Bill, BillLine, Outlet, Purchase, Supplier, Tenant
from . import service as S
from .models import InvCustomer, InvDoc, InvPayment

router = APIRouter(prefix="/invoicing", tags=["invoicing"])
public = APIRouter(prefix="/public/invoice", tags=["invoicing"])
MANAGE = require(Perm.invoices_manage)
GSTIN_RE = re.compile(r"^\d{2}[A-Z0-9]{13}$")


def _get(db: Session, model, id_, what: str = "Document"):
    row = db.get(model, id_)
    if row is None:
        raise S.not_found(what)
    return row


# ------------------------------------------------------------------ customers

class CustomerIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    gstin: str | None = Field(default=None, max_length=15)
    pan: str | None = Field(default=None, max_length=10)
    email: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=15)
    address: str | None = Field(default=None, max_length=500)
    city: str | None = Field(default=None, max_length=60)
    state_code: str | None = Field(default=None, max_length=2)
    pincode: str | None = Field(default=None, max_length=6)
    shipping_address: str | None = Field(default=None, max_length=500)
    payment_terms_days: int = Field(default=30, ge=0, le=365)
    credit_limit_paise: int | None = Field(default=None, ge=0)
    opening_paise: int = 0
    opening_on: date | None = None
    tags: list[str] = []
    notes: str | None = Field(default=None, max_length=1000)
    active: bool = True

    @field_validator("gstin")
    @classmethod
    def _g(cls, v: str | None) -> str | None:
        v = (v or "").strip().upper() or None
        if v and not GSTIN_RE.match(v):
            raise ValueError("GSTIN should be 15 letters and digits, starting with the 2-digit state code")
        return v


def _cust_out(c: InvCustomer, bal: dict | None = None) -> dict:
    return {"id": str(c.id), "name": c.name, "gstin": c.gstin, "pan": c.pan, "email": c.email, "phone": c.phone, "address": c.address,
            "city": c.city, "state_code": c.state_code, "state": S.STATES.get(c.state_code or "", ""), "pincode": c.pincode,
            "shipping_address": c.shipping_address, "payment_terms_days": c.payment_terms_days, "credit_limit_paise": c.credit_limit_paise,
            "opening_paise": c.opening_paise, "opening_on": c.opening_on.isoformat() if c.opening_on else None, "tags": c.tags or [],
            "notes": c.notes, "active": c.active, **(bal or {})}


def _balances(db: Session) -> dict[uuid.UUID, dict]:
    """Every customer's balance and overdue amount, from issued documents and payments."""
    today = S.today_ist()
    out: dict[uuid.UUID, dict] = defaultdict(lambda: {"balance_paise": 0, "overdue_paise": 0, "invoiced_paise": 0})
    for c in db.scalars(select(InvCustomer)):
        out[c.id]["balance_paise"] += c.opening_paise
    for d in db.scalars(select(InvDoc).where(InvDoc.status.in_(S.COUNTS), InvDoc.doc_type.in_(("invoice", "debit_note", "credit_note")))):
        if d.doc_type == "credit_note":
            continue            # already set against invoices in paid_paise; leftover counted below
        left = d.receivable_paise - d.paid_paise
        out[d.customer_id]["balance_paise"] += left
        out[d.customer_id]["invoiced_paise"] += d.receivable_paise
        if left > 0 and S.overdue_days(d, today) > 0:
            out[d.customer_id]["overdue_paise"] += left
    # money received beyond what the invoices asked for (advances) lowers the balance
    paid = dict(db.execute(select(InvPayment.customer_id, func.sum(InvPayment.amount_paise)).group_by(InvPayment.customer_id)).all())
    cn = dict(db.execute(select(InvDoc.customer_id, func.sum(InvDoc.total_paise)).where(InvDoc.doc_type == "credit_note", InvDoc.status.in_(S.COUNTS))
                         .group_by(InvDoc.customer_id)).all())
    used = dict(db.execute(select(InvDoc.customer_id, func.sum(InvDoc.paid_paise)).where(InvDoc.doc_type.in_(("invoice", "debit_note")), InvDoc.status.in_(S.COUNTS))
                           .group_by(InvDoc.customer_id)).all())
    for cid in set(paid) | set(cn):
        out[cid]["balance_paise"] -= max(0, int(paid.get(cid, 0) or 0) + int(cn.get(cid, 0) or 0) - int(used.get(cid, 0) or 0))
    return out


@router.get("/customers")
def list_customers(q: str | None = None, all: bool = False, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> list[dict]:
    qy = select(InvCustomer).order_by(func.lower(InvCustomer.name))
    if not all:
        qy = qy.where(InvCustomer.active.is_(True))
    if q:
        like = f"%{q.strip()}%"
        qy = qy.where(or_(InvCustomer.name.ilike(like), InvCustomer.gstin.ilike(like), InvCustomer.phone.ilike(like)))
    bal = _balances(db)
    return [_cust_out(c, bal.get(c.id)) for c in db.scalars(qy)]


@router.post("/customers", status_code=201)
def create_customer(body: CustomerIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    data = body.model_dump()
    data["state_code"] = data["state_code"] or S.state_of(data["gstin"])
    if data["gstin"] and db.scalar(select(InvCustomer.id).where(InvCustomer.gstin == data["gstin"])):
        raise HTTPException(status.HTTP_409_CONFLICT, "A customer with this GSTIN is already there")
    c = InvCustomer(tenant_id=auth.tenant_id, **data)
    db.add(c)
    db.flush()
    return _cust_out(c)


@router.put("/customers/{cid}")
def update_customer(cid: uuid.UUID, body: CustomerIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    c = _get(db, InvCustomer, cid, "Customer")
    data = body.model_dump()
    data["state_code"] = data["state_code"] or S.state_of(data["gstin"])
    for k, v in data.items():
        setattr(c, k, v)
    db.flush()
    S.settle(db, c.id)
    return _cust_out(c)


@router.get("/customers/{cid}")
def get_customer(cid: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    """The customer, their documents, payments and a running statement."""
    c = _get(db, InvCustomer, cid, "Customer")
    docs = list(db.scalars(select(InvDoc).where(InvDoc.customer_id == cid).order_by(InvDoc.doc_date.desc(), InvDoc.created_at.desc())))
    pays = list(db.scalars(select(InvPayment).where(InvPayment.customer_id == cid).order_by(InvPayment.paid_on.desc())))
    rows = []
    if c.opening_paise:
        rows.append({"date": (c.opening_on or date(2000, 1, 1)).isoformat(), "what": "Opening balance", "debit_paise": max(0, c.opening_paise),
                     "credit_paise": max(0, -c.opening_paise)})
    for d in docs:
        if d.status not in S.COUNTS or d.doc_type == "quote":
            continue
        cr = d.doc_type == "credit_note"
        rows.append({"date": d.doc_date.isoformat(), "what": f"{S.LABEL[d.doc_type]} {d.number}", "doc_id": str(d.id),
                     "debit_paise": 0 if cr else d.receivable_paise, "credit_paise": d.total_paise if cr else 0})
    for p in pays:
        rows.append({"date": p.paid_on.isoformat(), "what": f"Payment ({p.mode}){' · ' + p.reference if p.reference else ''}",
                     "debit_paise": 0, "credit_paise": p.amount_paise})
    rows.sort(key=lambda r: r["date"])
    run = 0
    for r in rows:
        run += r["debit_paise"] - r["credit_paise"]
        r["balance_paise"] = run
    return {**_cust_out(c, _balances(db).get(c.id)), "docs": [_doc_brief(d) for d in docs], "payments": [_pay_out(p) for p in pays], "statement": rows}


@router.delete("/customers/{cid}")
def delete_customer(cid: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    c = _get(db, InvCustomer, cid, "Customer")
    used = db.scalar(select(func.count()).select_from(InvDoc).where(InvDoc.customer_id == cid)) or 0
    used += db.scalar(select(func.count()).select_from(InvPayment).where(InvPayment.customer_id == cid)) or 0
    if used:
        c.active = False
        return {"ok": True, "archived": True}
    db.delete(c)
    return {"ok": True, "archived": False}


# ------------------------------------------------------------------ documents

class LineIn(BaseModel):
    description: str = Field(min_length=1, max_length=200)
    hsn: str | None = Field(default=None, max_length=8)
    qty: float = Field(gt=0, le=10_000_000)
    unit: str = Field(default="nos", max_length=10)
    rate_paise: int = Field(ge=0)
    discount_bp: int = Field(default=0, ge=0, le=10000)
    gst_bp: int = Field(default=1800, ge=0, le=2800)


class DocIn(BaseModel):
    doc_type: str = Field(default="invoice", pattern=r"^(invoice|quote|credit_note|debit_note)$")
    outlet_id: uuid.UUID
    customer_id: uuid.UUID
    doc_date: date
    due_date: date | None = None
    po_number: str | None = Field(default=None, max_length=40)
    po_date: date | None = None
    place_of_supply: str | None = Field(default=None, max_length=2)
    lines: list[LineIn] = Field(min_length=1, max_length=200)
    discount_bp: int = Field(default=0, ge=0, le=10000)
    shipping_paise: int = Field(default=0, ge=0)
    other_paise: int = Field(default=0, ge=0)
    tds_bp: int = Field(default=0, ge=0, le=2000)
    tds_section: str | None = Field(default=None, max_length=12)
    tcs_bp: int = Field(default=0, ge=0, le=500)
    tcs_section: str | None = Field(default=None, max_length=12)
    notes: str | None = Field(default=None, max_length=2000)
    terms: str | None = Field(default=None, max_length=2000)
    against_id: uuid.UUID | None = None


def _doc_brief(d: InvDoc) -> dict:
    return {"id": str(d.id), "doc_type": d.doc_type, "type_label": S.LABEL[d.doc_type], "number": d.number, "doc_date": d.doc_date.isoformat(),
            "due_date": d.due_date.isoformat() if d.due_date else None, "customer_id": str(d.customer_id), "customer_name": d.customer.get("name"),
            "customer_gstin": d.customer.get("gstin"), "total_paise": d.total_paise, "receivable_paise": d.receivable_paise,
            "paid_paise": d.paid_paise, "due_paise": max(0, d.receivable_paise - d.paid_paise) if d.doc_type in ("invoice", "debit_note") and d.status in S.COUNTS else 0,
            "status": d.status, "overdue_days": S.overdue_days(d, S.today_ist()) if d.status in ("issued", "partial") and d.doc_type in ("invoice", "debit_note") else 0,
            "outlet_id": str(d.outlet_id)}


def _doc_out(db: Session, d: InvDoc) -> dict:
    by_rate: dict[int, dict] = {}
    for ln in d.lines:
        b = by_rate.setdefault(ln["gst_bp"], {"gst_bp": ln["gst_bp"], "taxable_paise": 0, "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 0})
        for k in ("taxable_paise", "cgst_paise", "sgst_paise", "igst_paise"):
            b[k] += ln[k]
    st = S.settings(db, d.tenant_id)
    against = db.get(InvDoc, d.against_id) if d.against_id else None
    return {**_doc_brief(d), "customer": d.customer, "seller": d.seller, "po_number": d.po_number, "po_date": d.po_date.isoformat() if d.po_date else None,
            "place_of_supply": d.place_of_supply, "place_of_supply_name": S.STATES.get(d.place_of_supply or "", ""), "supply_type": d.supply_type,
            "lines": d.lines, "subtotal_paise": d.subtotal_paise, "discount_bp": d.discount_bp, "discount_paise": d.discount_paise,
            "taxable_paise": d.taxable_paise, "shipping_paise": d.shipping_paise, "other_paise": d.other_paise, "cgst_paise": d.cgst_paise,
            "sgst_paise": d.sgst_paise, "igst_paise": d.igst_paise, "round_off_paise": d.round_off_paise, "tds_bp": d.tds_bp,
            "tds_section": d.tds_section, "tds_paise": d.tds_paise, "tcs_bp": d.tcs_bp, "tcs_section": d.tcs_section, "tcs_paise": d.tcs_paise,
            "notes": d.notes, "terms": d.terms, "against_id": str(d.against_id) if d.against_id else None,
            "against_number": against.number if against else None, "converted_to_id": str(d.converted_to_id) if d.converted_to_id else None,
            "cancel_reason": d.cancel_reason, "gst_by_rate": sorted(by_rate.values(), key=lambda b: b["gst_bp"]),
            "bank": st.bank or {}, "brand_color": st.brand_color, "share_key": d.share_key}


def _fill(db: Session, auth: Auth, d: InvDoc, body: DocIn) -> None:
    outlet = db.get(Outlet, body.outlet_id)
    cust = db.get(InvCustomer, body.customer_id)
    if outlet is None or cust is None:
        raise S.not_found("Outlet or customer")
    tenant = db.get(Tenant, auth.tenant_id)
    seller = S.seller_of(outlet, tenant)
    pos = (body.place_of_supply or cust.state_code or S.state_of(cust.gstin) or seller["state_code"] or "").strip() or None
    intra = not (seller["state_code"] and pos and seller["state_code"] != pos)
    if body.doc_type in ("credit_note", "debit_note") and body.against_id:
        inv = db.get(InvDoc, body.against_id)
        if inv is None or inv.doc_type != "invoice" or inv.customer_id != cust.id:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Pick an invoice of the same customer")
    tot = S.compute([ln.model_dump() for ln in body.lines], body.discount_bp, body.shipping_paise, body.other_paise,
                    body.tds_bp if body.doc_type == "invoice" else 0, body.tcs_bp if body.doc_type == "invoice" else 0, intra)
    d.doc_type, d.outlet_id, d.customer_id = body.doc_type, outlet.id, cust.id
    d.customer, d.seller = S.snapshot(cust), seller
    d.doc_date = body.doc_date
    d.due_date = body.due_date or (body.doc_date + timedelta(days=cust.payment_terms_days) if body.doc_type in ("invoice", "debit_note") else
                                   body.doc_date + timedelta(days=15) if body.doc_type == "quote" else None)
    d.po_number, d.po_date, d.place_of_supply, d.supply_type = body.po_number, body.po_date, pos, "intra" if intra else "inter"
    d.discount_bp, d.shipping_paise, d.other_paise = body.discount_bp, body.shipping_paise, body.other_paise
    d.tds_bp, d.tds_section, d.tcs_bp, d.tcs_section = (body.tds_bp, body.tds_section, body.tcs_bp, body.tcs_section) if body.doc_type == "invoice" else (0, None, 0, None)
    d.notes, d.terms = body.notes, body.terms
    if body.doc_type in ("credit_note", "debit_note"):
        d.against_id = body.against_id
    for k, v in tot.items():
        setattr(d, k, v)


@router.get("/docs")
def list_docs(doc_type: str | None = None, status_: str | None = Query(default=None, alias="status"), customer_id: uuid.UUID | None = None,
              q: str | None = None, date_from: date | None = None, date_to: date | None = None,
              auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> list[dict]:
    qy = select(InvDoc).order_by(InvDoc.doc_date.desc(), InvDoc.created_at.desc())
    if doc_type:
        qy = qy.where(InvDoc.doc_type == doc_type)
    if customer_id:
        qy = qy.where(InvDoc.customer_id == customer_id)
    if date_from:
        qy = qy.where(InvDoc.doc_date >= date_from)
    if date_to:
        qy = qy.where(InvDoc.doc_date <= date_to)
    if status_ == "overdue":
        qy = qy.where(InvDoc.status.in_(("issued", "partial")), func.coalesce(InvDoc.due_date, InvDoc.doc_date) < S.today_ist())
    elif status_ == "unpaid":
        qy = qy.where(InvDoc.status.in_(("issued", "partial")))
    elif status_:
        qy = qy.where(InvDoc.status == status_)
    rows = [_doc_brief(d) for d in db.scalars(qy.limit(1000))]
    if q:
        ql = q.strip().lower()
        rows = [r for r in rows if ql in f"{r['number'] or ''} {r['customer_name'] or ''} {r['customer_gstin'] or ''}".lower()]
    return rows


@router.post("/docs", status_code=201)
def create_doc(body: DocIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = InvDoc(tenant_id=auth.tenant_id, status="draft", created_by=auth.user_id, lines=[], customer={}, seller={})
    _fill(db, auth, d, body)
    db.add(d)
    db.flush()
    return _doc_out(db, d)


@router.get("/docs/{did}")
def get_doc(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = _get(db, InvDoc, did)
    return _doc_out(db, d)


@router.put("/docs/{did}")
def update_doc(did: uuid.UUID, body: DocIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = _get(db, InvDoc, did)
    if d.status != "draft" and not (d.doc_type == "quote" and d.status == "issued"):
        raise HTTPException(status.HTTP_409_CONFLICT, "An issued document can't be changed. Cancel it, or make a credit note.")
    if body.doc_type != d.doc_type:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The document type can't change")
    _fill(db, auth, d, body)
    db.flush()
    return _doc_out(db, d)


@router.delete("/docs/{did}")
def delete_doc(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = _get(db, InvDoc, did)
    if d.status != "draft":
        raise HTTPException(status.HTTP_409_CONFLICT, "Only drafts can be deleted. Cancel an issued document instead.")
    db.delete(d)
    return {"ok": True}


def _series_suffix(db: Session, outlet_id: uuid.UUID) -> str:
    """When the business has outlets with different GSTINs, each GSTIN needs its own invoice series."""
    gstins = {g for g in db.scalars(select(Outlet.gstin).where(Outlet.gstin.is_not(None), Outlet.is_training.is_(False))) if g}
    if len(gstins) <= 1:
        return ""
    o = db.get(Outlet, outlet_id)
    return (o.code or "").upper() if o else ""


@router.post("/docs/{did}/issue")
def issue_doc(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = _get(db, InvDoc, did)
    if d.status != "draft":
        raise HTTPException(status.HTTP_409_CONFLICT, "Already issued")
    if d.total_paise <= 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The total is zero")
    S.next_number(db, auth.tenant_id, d, _series_suffix(db, d.outlet_id))
    d.status, d.issued_at = "issued", datetime.now(timezone.utc)
    S.share_key(d)
    db.flush()
    if d.doc_type != "quote":
        S.settle(db, d.customer_id)
    return _doc_out(db, d)


class CancelIn(BaseModel):
    reason: str = Field(min_length=2, max_length=200)


@router.post("/docs/{did}/cancel")
def cancel_doc(did: uuid.UUID, body: CancelIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    d = _get(db, InvDoc, did)
    if d.status in ("draft", "cancelled"):
        raise HTTPException(status.HTTP_409_CONFLICT, "Only issued documents can be cancelled (delete a draft)")
    if d.doc_type in ("invoice", "debit_note"):
        tied = db.scalar(select(func.count()).select_from(InvPayment).where(InvPayment.doc_id == d.id)) or 0
        if tied:
            raise HTTPException(status.HTTP_409_CONFLICT, "Payments are recorded against this invoice. Delete them first, or make a credit note.")
    d.status, d.cancel_reason, d.paid_paise = "cancelled", body.reason.strip(), 0
    db.flush()
    S.settle(db, d.customer_id)
    return _doc_out(db, d)


@router.post("/docs/{did}/duplicate", status_code=201)
def duplicate_doc(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    src = _get(db, InvDoc, did)
    body = DocIn(doc_type=src.doc_type if src.doc_type != "credit_note" else "invoice", outlet_id=src.outlet_id, customer_id=src.customer_id,
                 doc_date=S.today_ist(), po_number=None, place_of_supply=src.place_of_supply,
                 lines=[LineIn(**{k: ln[k] for k in ("description", "hsn", "qty", "unit", "rate_paise", "discount_bp", "gst_bp") if k in ln}) for ln in src.lines],
                 discount_bp=src.discount_bp, shipping_paise=src.shipping_paise, other_paise=src.other_paise, tds_bp=src.tds_bp,
                 tds_section=src.tds_section, tcs_bp=src.tcs_bp, tcs_section=src.tcs_section, notes=src.notes, terms=src.terms)
    return create_doc(body, auth, db)


@router.post("/docs/{did}/convert", status_code=201)
def convert_quote(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    """A quote becomes a draft invoice with the same lines; the quote is marked converted."""
    q = _get(db, InvDoc, did)
    if q.doc_type != "quote" or q.status not in ("draft", "issued"):
        raise HTTPException(status.HTTP_409_CONFLICT, "Only an open quote can be turned into an invoice")
    out = duplicate_doc(did, auth, db)
    inv = db.get(InvDoc, uuid.UUID(out["id"]))
    inv.doc_type, inv.against_id = "invoice", q.id
    cust = db.get(InvCustomer, inv.customer_id)
    inv.due_date = inv.doc_date + timedelta(days=cust.payment_terms_days)
    q.status, q.converted_to_id = "converted", inv.id
    db.flush()
    return _doc_out(db, inv)


@router.post("/docs/{did}/share")
def share_doc(did: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    from ..services.sms import app_base_url
    d = _get(db, InvDoc, did)
    if d.status == "draft":
        raise HTTPException(status.HTTP_409_CONFLICT, "Issue it first")
    key = S.share_key(d)
    db.flush()
    link = f"{app_base_url(db.get(Tenant, auth.tenant_id))}/i/{key}"
    due = max(0, d.receivable_paise - d.paid_paise)
    text = (f"{S.LABEL[d.doc_type]} {d.number} from {d.seller.get('name')} for ₹{d.total_paise / 100:,.2f}"
            + (f", due {d.due_date:%d %b %Y}" if d.due_date and due and d.doc_type == "invoice" else "") + f": {link}")
    return {"link": link, "text": text, "phone": d.customer.get("phone")}


@router.get("/items")
def suggest_items(q: str = "", auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> list[dict]:
    """Lines used before, latest first, to fill a new line quickly."""
    seen: dict[str, dict] = {}
    ql = q.strip().lower()
    for d in db.scalars(select(InvDoc).order_by(InvDoc.created_at.desc()).limit(300)):
        for ln in d.lines:
            k = ln["description"].strip().lower()
            if k not in seen and (not ql or ql in k):
                seen[k] = {kk: ln.get(kk) for kk in ("description", "hsn", "unit", "rate_paise", "gst_bp")}
    return list(seen.values())[:15]


# ------------------------------------------------------------------ payments

class PaymentIn(BaseModel):
    customer_id: uuid.UUID
    doc_id: uuid.UUID | None = None
    amount_paise: int = Field(gt=0)
    paid_on: date
    mode: str = Field(default="upi", pattern=r"^(cash|upi|bank|cheque|card|other)$")
    reference: str | None = Field(default=None, max_length=60)
    notes: str | None = Field(default=None, max_length=200)


def _pay_out(p: InvPayment, num: str | None = None) -> dict:
    return {"id": str(p.id), "customer_id": str(p.customer_id), "doc_id": str(p.doc_id) if p.doc_id else None, "doc_number": num,
            "amount_paise": p.amount_paise, "paid_on": p.paid_on.isoformat(), "mode": p.mode, "reference": p.reference, "notes": p.notes}


@router.get("/payments")
def list_payments(customer_id: uuid.UUID | None = None, date_from: date | None = None, date_to: date | None = None,
                  auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> list[dict]:
    qy = select(InvPayment).order_by(InvPayment.paid_on.desc(), InvPayment.created_at.desc())
    if customer_id:
        qy = qy.where(InvPayment.customer_id == customer_id)
    if date_from:
        qy = qy.where(InvPayment.paid_on >= date_from)
    if date_to:
        qy = qy.where(InvPayment.paid_on <= date_to)
    pays = list(db.scalars(qy.limit(1000)))
    names = {c.id: c.name for c in db.scalars(select(InvCustomer))}
    nums = {d.id: d.number for d in db.scalars(select(InvDoc).where(InvDoc.id.in_([p.doc_id for p in pays if p.doc_id])))} if pays else {}
    return [{**_pay_out(p, nums.get(p.doc_id)), "customer_name": names.get(p.customer_id)} for p in pays]


@router.post("/payments", status_code=201)
def add_payment(body: PaymentIn, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    if db.get(InvCustomer, body.customer_id) is None:
        raise S.not_found("Customer")
    if body.doc_id:
        d = db.get(InvDoc, body.doc_id)
        if d is None or d.customer_id != body.customer_id or d.doc_type not in ("invoice", "debit_note") or d.status not in S.COUNTS:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Pick an issued invoice of this customer")
    p = InvPayment(tenant_id=auth.tenant_id, created_by=auth.user_id, **body.model_dump())
    db.add(p)
    db.flush()
    if p.mode in ("upi", "bank", "cheque"):    # its bank line already read? link it, so it counts once
        from ..banking.match import claim_for
        with db.begin_nested():
            claim_for(db, p.amount_paise, p.paid_on, money_in=True)
    bal = S.settle(db, body.customer_id)
    return {**_pay_out(p), **bal}


@router.delete("/payments/{pid}")
def delete_payment(pid: uuid.UUID, auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    p = _get(db, InvPayment, pid, "Payment")
    cid = p.customer_id
    db.delete(p)
    db.flush()
    return {"ok": True, **S.settle(db, cid)}


# ------------------------------------------------------------------ overview and reports

def _month_add(d: date, n: int) -> date:
    m = d.month - 1 + n
    return date(d.year + m // 12, m % 12 + 1, 1)


@router.get("/overview")
def overview(auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    """Receivables, aging, this month, sales trend, top customers, overdue and recent payments."""
    today = S.today_ist()
    m1 = today.replace(day=1)
    open_docs = list(db.scalars(select(InvDoc).where(InvDoc.status.in_(("issued", "partial")), InvDoc.doc_type.in_(("invoice", "debit_note")))))
    aging = {k: 0 for k in ("current", "1-30", "31-60", "61-90", "90+")}
    by_cust: dict[uuid.UUID, dict] = {}
    for d in open_docs:
        left = d.receivable_paise - d.paid_paise
        days = S.overdue_days(d, today)
        aging[S.bucket(days)] += left
        c = by_cust.setdefault(d.customer_id, {"customer_id": str(d.customer_id), "name": d.customer.get("name"), "due_paise": 0,
                                               "overdue_paise": 0, "oldest_days": 0, **{k: 0 for k in aging}})
        c["due_paise"] += left
        c[S.bucket(days)] += left
        if days > 0:
            c["overdue_paise"] += left
            c["oldest_days"] = max(c["oldest_days"], days)
    trend = []
    for i in range(5, -1, -1):
        a, b = _month_add(m1, -i), _month_add(m1, -i + 1)
        inv = db.scalar(select(func.coalesce(func.sum(InvDoc.total_paise), 0)).where(InvDoc.doc_type == "invoice", InvDoc.status.in_(S.COUNTS),
                                                                                  InvDoc.doc_date >= a, InvDoc.doc_date < b)) or 0
        cn = db.scalar(select(func.coalesce(func.sum(InvDoc.total_paise), 0)).where(InvDoc.doc_type == "credit_note", InvDoc.status.in_(S.COUNTS),
                                                                                 InvDoc.doc_date >= a, InvDoc.doc_date < b)) or 0
        got = db.scalar(select(func.coalesce(func.sum(InvPayment.amount_paise), 0)).where(InvPayment.paid_on >= a, InvPayment.paid_on < b)) or 0
        trend.append({"month": a.strftime("%Y-%m"), "invoiced_paise": int(inv) - int(cn), "collected_paise": int(got)})
    top = db.execute(select(InvDoc.customer_id, func.max(InvDoc.customer["name"].astext), func.sum(InvDoc.total_paise), func.count())
                     .where(InvDoc.doc_type == "invoice", InvDoc.status.in_(S.COUNTS), InvDoc.doc_date >= _month_add(m1, -11))
                     .group_by(InvDoc.customer_id).order_by(func.sum(InvDoc.total_paise).desc()).limit(5)).all()
    # average days from invoice to fully paid, last 90 days of paid invoices (by their last payment)
    speed = []
    for d in db.scalars(select(InvDoc).where(InvDoc.doc_type == "invoice", InvDoc.status == "paid", InvDoc.doc_date >= today - timedelta(days=180))):
        last = db.scalar(select(func.max(InvPayment.paid_on)).where(InvPayment.customer_id == d.customer_id, InvPayment.paid_on >= d.doc_date))
        if last:
            speed.append((last - d.doc_date).days)
    names = {c.id: c.name for c in db.scalars(select(InvCustomer))}
    recent = [{**_pay_out(p), "customer_name": names.get(p.customer_id)} for p in
              db.scalars(select(InvPayment).order_by(InvPayment.paid_on.desc(), InvPayment.created_at.desc()).limit(8))]
    month_inv = trend[-1]["invoiced_paise"]
    return {"receivable_paise": sum(aging.values()), "overdue_paise": sum(v for k, v in aging.items() if k != "current"),
            "aging": aging, "month_invoiced_paise": month_inv, "month_collected_paise": trend[-1]["collected_paise"],
            "drafts": db.scalar(select(func.count()).select_from(InvDoc).where(InvDoc.status == "draft")) or 0,
            "open_quotes": db.scalar(select(func.count()).select_from(InvDoc).where(InvDoc.doc_type == "quote", InvDoc.status == "issued")) or 0,
            "trend": trend, "top_customers": [{"customer_id": str(c), "name": n, "total_paise": int(t), "count": k} for c, n, t, k in top],
            "overdue_customers": sorted([c for c in by_cust.values() if c["overdue_paise"] > 0], key=lambda c: -c["overdue_paise"])[:8],
            "aging_by_customer": sorted(by_cust.values(), key=lambda c: -c["due_paise"]),
            "avg_days_to_collect": round(sum(speed) / len(speed)) if speed else None, "recent_payments": recent}


def _month(month: str) -> tuple[date, date]:
    if not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", month or ""):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Month should look like 2026-11")
    y, m = (int(x) for x in month.split("-"))
    a = date(y, m, 1)
    return a, _month_add(a, 1) - timedelta(days=1)


def _gst_scope(db: Session, gstin: str | None) -> tuple[str | None, list[uuid.UUID]]:
    """The GSTIN the return is for, and its outlets. With one GSTIN in the business it is picked by itself."""
    outlets = [o for o in db.scalars(select(Outlet).where(Outlet.is_training.is_(False)))]
    gstins = sorted({(o.gstin or "").upper() for o in outlets if o.gstin})
    g = (gstin or "").strip().upper() or (gstins[0] if len(gstins) == 1 else None)
    if g is None and len(gstins) > 1:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Pick which GSTIN: " + ", ".join(gstins))
    keep = [o.id for o in outlets if (o.gstin or "").upper() == g] if g else [o.id for o in outlets]
    return g, keep


@router.get("/gstins")
def gstins(auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> list[dict]:
    out: dict[str, list[str]] = defaultdict(list)
    for o in db.scalars(select(Outlet).where(Outlet.is_training.is_(False), Outlet.gstin.is_not(None))):
        out[o.gstin.upper()].append(o.name)
    return [{"gstin": g, "outlets": n} for g, n in sorted(out.items())]


@router.get("/gstr1")
def gstr1(month: str, gstin: str | None = None, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    """Outward supplies for one month in GSTR-1's sections: B2B, B2CL, B2CS, credit/debit notes, HSN and documents.
    POS bills of the same GSTIN go in too: with the customer's GSTIN as B2B, the rest in B2CS by rate."""
    d1, d2 = _month(month)
    g, outlets = _gst_scope(db, gstin)
    seller_state = S.state_of(g)
    b2b, b2cl, cdnr, cdnur = [], [], [], []
    b2cs: dict[tuple, dict] = {}
    hsn: dict[tuple, dict] = {}
    series: dict[str, dict] = {}

    def add_b2cs(pos, rate, intra, taxable, c, s_, i):
        k = (pos or seller_state or "", rate, "intra" if intra else "inter")
        r = b2cs.setdefault(k, {"place_of_supply": k[0], "gst_bp": rate, "supply_type": k[2], "taxable_paise": 0, "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 0})
        r["taxable_paise"] += taxable; r["cgst_paise"] += c; r["sgst_paise"] += s_; r["igst_paise"] += i  # noqa: E702

    def add_hsn(code, desc, unit, rate, qty, taxable, c, s_, i):
        k = ((code or "").strip() or "-", rate, (unit or "NOS").upper()[:3])
        r = hsn.setdefault(k, {"hsn": k[0], "description": desc, "uqc": k[2], "gst_bp": rate, "qty": 0.0, "taxable_paise": 0, "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 0})
        r["qty"] += qty; r["taxable_paise"] += taxable; r["cgst_paise"] += c; r["sgst_paise"] += s_; r["igst_paise"] += i  # noqa: E702

    def track(num, cancelled=False):
        if not num:
            return
        pre = num.rsplit("/", 1)[0] if "/" in num else num.rstrip("0123456789") or "BILL"
        s_ = series.setdefault(pre, {"series": pre, "from": num, "to": num, "total": 0, "cancelled": 0})
        s_["from"], s_["to"] = min(s_["from"], num), max(s_["to"], num)
        s_["total"] += 1
        s_["cancelled"] += 1 if cancelled else 0

    docs = list(db.scalars(select(InvDoc).where(InvDoc.outlet_id.in_(outlets), InvDoc.doc_type.in_(("invoice", "credit_note", "debit_note")),
                                               InvDoc.status.in_(S.COUNTS + ("cancelled",)), InvDoc.doc_date >= d1, InvDoc.doc_date <= d2)
                          .order_by(InvDoc.doc_date, InvDoc.number)))
    for d in docs:
        track(d.number, d.status == "cancelled")
        if d.status == "cancelled":
            continue
        row = {"number": d.number, "date": d.doc_date.isoformat(), "customer": d.customer.get("name"), "gstin": d.customer.get("gstin"),
               "place_of_supply": d.place_of_supply, "supply_type": d.supply_type, "taxable_paise": d.taxable_paise, "cgst_paise": d.cgst_paise,
               "sgst_paise": d.sgst_paise, "igst_paise": d.igst_paise, "value_paise": d.total_paise, "source": "Invoice",
               "rates": sorted({ln["gst_bp"] for ln in d.lines})}
        if d.doc_type != "invoice":
            (cdnr if row["gstin"] else cdnur).append({**row, "note_type": "C" if d.doc_type == "credit_note" else "D"})
            continue
        if row["gstin"]:
            b2b.append(row)
        elif d.supply_type == "inter" and d.total_paise > 25_000_000:
            b2cl.append(row)
        else:
            for ln in d.lines:
                add_b2cs(d.place_of_supply, ln["gst_bp"], d.supply_type == "intra", ln["taxable_paise"], ln["cgst_paise"], ln["sgst_paise"], ln["igst_paise"])
        for ln in d.lines:
            add_hsn(ln.get("hsn"), ln["description"], ln.get("unit"), ln["gst_bp"], float(ln["qty"]), ln["taxable_paise"], ln["cgst_paise"], ln["sgst_paise"], ln["igst_paise"])
    # POS bills
    bills = list(db.scalars(select(Bill).where(Bill.outlet_id.in_(outlets), Bill.business_date >= d1, Bill.business_date <= d2)
                            .order_by(Bill.business_date, Bill.invoice_no)))
    for b in bills:
        track(b.invoice_no, b.status != "paid")
    paid_ids = [b.id for b in bills if b.status == "paid"]
    lines_by: dict[uuid.UUID, list] = defaultdict(list)
    if paid_ids:
        for ln in db.scalars(select(BillLine).where(BillLine.bill_id.in_(paid_ids))):
            lines_by[ln.bill_id].append(ln)
    for b in bills:
        if b.status != "paid":
            continue
        intra = not (b.igst_paise or 0)
        if (b.customer_gstin or "").strip():
            b2b.append({"number": b.invoice_no, "date": b.business_date.isoformat(), "customer": b.customer_name, "gstin": b.customer_gstin.upper(),
                        "place_of_supply": S.state_of(b.customer_gstin, seller_state), "supply_type": "intra" if intra else "inter",
                        "taxable_paise": b.taxable_paise, "cgst_paise": b.cgst_paise, "sgst_paise": b.sgst_paise, "igst_paise": b.igst_paise,
                        "value_paise": b.total_paise, "source": "POS bill", "rates": sorted({ln.rate_bp for ln in lines_by[b.id]})})
        else:
            for ln in lines_by[b.id]:
                add_b2cs(seller_state, ln.rate_bp, intra, ln.taxable_paise, ln.cgst_paise, ln.sgst_paise, ln.igst_paise)
        for ln in lines_by[b.id]:
            add_hsn(ln.hsn_sac, ln.item_name, "NOS", ln.rate_bp, float(ln.qty), ln.taxable_paise, ln.cgst_paise, ln.sgst_paise, ln.igst_paise)
    def tot(rows):
        return {k: sum(r[k] for r in rows) for k in ("taxable_paise", "cgst_paise", "sgst_paise", "igst_paise")}
    all_out = b2b + b2cl + list(b2cs.values())
    notes_c = [r for r in cdnr + cdnur if r["note_type"] == "C"]
    notes_d = [r for r in cdnr + cdnur if r["note_type"] == "D"]
    t_out, t_c, t_d = tot(all_out), tot(notes_c), tot(notes_d)
    return {"month": month, "period": f"{d1:%m%Y}", "gstin": g, "b2b": b2b, "b2cl": b2cl, "b2cs": sorted(b2cs.values(), key=lambda r: (r["place_of_supply"], r["gst_bp"])),
            "cdnr": cdnr, "cdnur": cdnur, "hsn": sorted(hsn.values(), key=lambda r: (r["hsn"], r["gst_bp"])), "docs": sorted(series.values(), key=lambda s: s["series"]),
            "totals": {k: t_out[k] - t_c[k] + t_d[k] for k in t_out}}


@router.get("/gstr3b")
def gstr3b(month: str, gstin: str | None = None, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    """GSTR-3B for a month: 3.1 outward supplies (invoices + POS bills - credit notes), 4 input tax credit from purchase bills
    with the supplier's GSTIN, and 6.1 tax to pay after setting ITC off (simple set-off; your CA does the exact order)."""
    r1 = gstr1(month, gstin, auth, db)
    nil = sum(r["taxable_paise"] for r in r1["b2cs"] if r["gst_bp"] == 0)
    out = {**r1["totals"]}
    out["taxable_paise"] -= nil
    d1, d2 = _month(month)
    _, outlets = _gst_scope(db, gstin)
    seller_state = S.state_of(r1["gstin"])
    itc = {"taxable_paise": 0, "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 0, "bills": 0}
    for p, sup in db.execute(select(Purchase, Supplier).join(Supplier, Supplier.id == Purchase.supplier_id)
                             .where(Purchase.outlet_id.in_(outlets), Purchase.status == "posted", Purchase.invoice_date >= d1,
                                    Purchase.invoice_date <= d2, Supplier.gstin.is_not(None))).all():
        if not (sup.gstin or "").strip() or not p.tax_paise:
            continue
        itc["bills"] += 1
        itc["taxable_paise"] += p.amount_paise
        if seller_state and S.state_of(sup.gstin) and S.state_of(sup.gstin) != seller_state:
            itc["igst_paise"] += p.tax_paise
        else:
            itc["cgst_paise"] += p.tax_paise // 2
            itc["sgst_paise"] += p.tax_paise - p.tax_paise // 2
    # simple set-off: IGST credit first against IGST, then CGST and SGST; CGST/SGST credit against their own heads
    pay = {"igst": out["igst_paise"], "cgst": out["cgst_paise"], "sgst": out["sgst_paise"]}
    ig = itc["igst_paise"]
    for head in ("igst", "cgst", "sgst"):
        use = min(ig, pay[head])
        pay[head] -= use
        ig -= use
    pay["cgst"] = max(0, pay["cgst"] - itc["cgst_paise"])
    pay["sgst"] = max(0, pay["sgst"] - itc["sgst_paise"])
    return {"month": month, "gstin": r1["gstin"], "outward": {**out, "nil_rated_paise": nil}, "itc": itc,
            "payable": {"igst_paise": pay["igst"], "cgst_paise": pay["cgst"], "sgst_paise": pay["sgst"], "total_paise": sum(pay.values())}}


# ------------------------------------------------------------------ settings

class SettingsIn(BaseModel):
    prefixes: dict[str, str] = {}
    terms: str | None = Field(default=None, max_length=2000)
    notes: str | None = Field(default=None, max_length=2000)
    payment_terms_days: int = Field(default=30, ge=0, le=365)
    bank: dict[str, str] = {}
    brand_color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")


def _settings_out(db: Session, tenant_id) -> dict:
    s = S.settings(db, tenant_id)
    return {"prefixes": {**S.PREFIX, **(s.prefixes or {})}, "terms": s.terms, "notes": s.notes, "payment_terms_days": s.payment_terms_days,
            "bank": s.bank or {}, "brand_color": s.brand_color, "states": S.STATES}


@router.get("/settings")
def get_settings(auth: Auth = Depends(MANAGE), db: Session = Depends(get_db)) -> dict:
    return _settings_out(db, auth.tenant_id)


@router.put("/settings")
def put_settings(body: SettingsIn, auth: Auth = Depends(require(Perm.tenant_settings)), db: Session = Depends(get_db)) -> dict:
    s = S.settings(db, auth.tenant_id)
    s.prefixes = {k: re.sub(r"[^A-Z0-9]", "", v.upper())[:8] for k, v in body.prefixes.items() if k in S.PREFIX and v.strip()}
    s.terms, s.notes, s.payment_terms_days, s.brand_color = body.terms, body.notes, body.payment_terms_days, body.brand_color
    s.bank = {k: v.strip()[:60] for k, v in body.bank.items() if k in ("bank_name", "account_name", "account_number", "ifsc", "branch") and v.strip()}
    db.flush()
    return _settings_out(db, auth.tenant_id)


# ------------------------------------------------------------------ public link

@public.get("/{key}")
def public_doc(key: str) -> dict:
    """The invoice / quote the customer opens from the shared link (no sign-in)."""
    from ..db import system_session
    if not re.match(r"^[A-Za-z0-9_-]{8,16}$", key):
        raise S.not_found()
    with system_session() as db:
        d = db.scalar(select(InvDoc).where(InvDoc.share_key == key))
        if d is None or d.status == "draft":
            raise S.not_found()
        out = _doc_out(db, d)
        out.pop("share_key", None)
        return out
