"""wise-plus: customer dues (khata) for counter customers.

A customer's balance = old balance (entered once, when they start on the app) + bills given on Credit
- money received back +/- corrections. Credit bills already live on bills (payment mode "due"); this file
keeps the rest in one ledger, `customer_dues`.

Money received in cash goes into the open shift as cash-in, so the drawer count expects it. Cash, UPI and
card receipts all become Receipt vouchers in Tally against "Credit Customers".
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import (BigInteger, Boolean, CheckConstraint, Date, DateTime, ForeignKey, String, case, func, or_,
                        select)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, Session, mapped_column

from .core.kds import business_date
from .core.permissions import Perm

from .deps import Auth, ensure_outlet_access, get_db, require
from .models import Base, Bill, CashMovement, Customer, Outlet, Payment, User, pk, tenant_fk
from .routers.common import get_or_404
from .services import audit

router = APIRouter(tags=["dues"])

KINDS = ("opening", "receipt", "adjust")
MODES = ("cash", "upi", "card", "bank")
MODE_LABEL = {"cash": "Cash", "upi": "UPI", "card": "Card", "bank": "Bank transfer"}


class CustomerDue(Base):
    __tablename__ = "customer_dues"
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    customer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("customers.id"), index=True, nullable=False)
    outlet_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("outlets.id"))
    kind: Mapped[str] = mapped_column(String(8), nullable=False)            # opening | receipt | adjust
    # opening: what they owed before (+); receipt: money received (+, lowers the balance);
    # adjust: + they owe more, - they owe less
    amount_paise: Mapped[int] = mapped_column(BigInteger, nullable=False)
    mode: Mapped[str | None] = mapped_column(String(5))                    # receipts: cash | upi | card | bank
    on_date: Mapped[date] = mapped_column(Date, nullable=False)
    note: Mapped[str | None] = mapped_column(String(160))
    shift_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("shifts.id"))
    cash_movement_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("cash_movements.id"))
    voided: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false", nullable=False)
    void_reason: Mapped[str | None] = mapped_column(String(160))
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    __table_args__ = (
        CheckConstraint("kind in ('opening','receipt','adjust')", name="ck_due_kind"),
        CheckConstraint("kind = 'adjust' or amount_paise > 0", name="ck_due_amount"),
        CheckConstraint("kind <> 'receipt' or mode in ('cash','upi','card','bank')", name="ck_due_mode"),
    )


# ------------------------------------------------------------------ balances

def _phone(p: str) -> str:
    d = "".join(ch for ch in p if ch.isdigit())
    return d[-10:] if len(d) >= 10 else d


def _credit_by_phone(db: Session, phones: list[str] | None = None) -> dict[str, tuple[int, date | None]]:
    """Bills given on Credit, per customer mobile: total due and the last credit date."""
    q = (select(Bill.customer_phone, func.sum(Payment.amount_paise), func.max(Bill.business_date))
         .join(Payment, Payment.bill_id == Bill.id)
         .where(Bill.status == "paid", Payment.mode == "due", Bill.customer_phone.is_not(None)).group_by(Bill.customer_phone))
    if phones is not None:
        q = q.where(Bill.customer_phone.in_(phones))
    return {p: (int(s or 0), d) for p, s, d in db.execute(q)}


def _ledger_by_customer(db: Session, ids: list[uuid.UUID] | None = None) -> dict[uuid.UUID, tuple[int, date | None]]:
    """Old balance + corrections - money received, per customer, and the last entry date."""
    signed = func.sum(case((CustomerDue.kind == "receipt", -CustomerDue.amount_paise), else_=CustomerDue.amount_paise))
    q = select(CustomerDue.customer_id, signed, func.max(CustomerDue.on_date)).where(CustomerDue.voided.is_(False)).group_by(CustomerDue.customer_id)
    if ids is not None:
        q = q.where(CustomerDue.customer_id.in_(ids))
    return {c: (int(s or 0), d) for c, s, d in db.execute(q)}


def balance(db: Session, c: Customer) -> int:
    credit = _credit_by_phone(db, [c.phone]).get(c.phone, (0, None))[0]
    return credit + _ledger_by_customer(db, [c.id]).get(c.id, (0, None))[0]


def _customer_by_phone(db: Session, tenant_id: uuid.UUID, phone: str, name: str | None) -> Customer:
    p = _phone(phone)
    if len(p) != 10:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Enter a 10-digit mobile number")
    c = db.scalar(select(Customer).where(Customer.phone == p))
    if c is None:
        c = Customer(tenant_id=tenant_id, phone=p, name=(name or "").strip() or None, first_visit=business_date())
        db.add(c)
        db.flush()
    elif name and name.strip() and not c.name:
        c.name = name.strip()
    return c


# ------------------------------------------------------------------ list and statement

@router.get("/dues")
def list_dues(q: str | None = None, all: bool = False, auth: Auth = Depends(require(Perm.billing)),  # noqa: A002
              db: Session = Depends(get_db)) -> dict:
    """Customers with a balance (owing first). all=true also lists those settled."""
    credit = _credit_by_phone(db)
    ledger = _ledger_by_customer(db)
    custs = db.scalars(select(Customer).where(or_(Customer.phone.in_(list(credit)) if credit else False,
                                                  Customer.id.in_(list(ledger)) if ledger else False)))
    rows = []
    for c in custs:
        cr, d1 = credit.get(c.phone, (0, None))
        lg, d2 = ledger.get(c.id, (0, None))
        bal = cr + lg
        if not all and bal == 0:
            continue
        if q and q.strip() and q.strip().lower() not in f"{c.phone} {(c.name or '').lower()}":
            continue
        last = max([d for d in (d1, d2) if d], default=None)
        rows.append({"id": str(c.id), "phone": c.phone, "name": c.name, "balance_paise": bal,
                     "last": last.isoformat() if last else None})
    rows.sort(key=lambda r: (-r["balance_paise"], r["name"] or r["phone"]))
    return {"customers": rows, "total_owed_paise": sum(r["balance_paise"] for r in rows if r["balance_paise"] > 0)}


@router.get("/dues/{customer_id}")
def statement(customer_id: uuid.UUID, auth: Auth = Depends(require(Perm.billing)), db: Session = Depends(get_db)) -> dict:
    """Every line of the customer's account, oldest first, with the running balance."""
    c = get_or_404(db, Customer, customer_id, "Customer")
    names = {u.id: u.name for u in db.scalars(select(User))}
    lines = []
    for b, due in db.execute(select(Bill, func.sum(Payment.amount_paise)).join(Payment, Payment.bill_id == Bill.id)
                             .where(Bill.status == "paid", Payment.mode == "due", Bill.customer_phone == c.phone)
                             .group_by(Bill.id)):
        lines.append({"id": str(b.id), "kind": "bill", "date": b.business_date.isoformat(), "at": b.created_at.isoformat() if b.created_at else None,
                      "text": f"Bill {b.invoice_no} on credit", "debit_paise": int(due), "credit_paise": 0, "voided": False, "by": None})
    for e in db.scalars(select(CustomerDue).where(CustomerDue.customer_id == c.id)):
        if e.kind == "receipt":
            text, dr, cr = f"Paid by {MODE_LABEL.get(e.mode or '', e.mode)}", 0, e.amount_paise
        elif e.kind == "opening":
            text, dr, cr = "Old balance", e.amount_paise, 0
        else:
            text, dr, cr = "Correction", max(e.amount_paise, 0), max(-e.amount_paise, 0)
        if e.note:
            text += f" ({e.note})"
        lines.append({"id": str(e.id), "kind": e.kind, "date": e.on_date.isoformat(), "at": e.created_at.isoformat() if e.created_at else None,
                      "text": text, "debit_paise": dr, "credit_paise": cr, "voided": e.voided, "void_reason": e.void_reason,
                      "by": names.get(e.created_by) if e.created_by else None})
    lines.sort(key=lambda x: (x["date"], 0 if x["kind"] == "opening" else 1, x["at"] or ""))
    run = 0
    for ln in lines:
        if not ln["voided"]:
            run += ln["debit_paise"] - ln["credit_paise"]
        ln["balance_paise"] = run
    return {"id": str(c.id), "phone": c.phone, "name": c.name, "balance_paise": run, "lines": lines}


# ------------------------------------------------------------------ entries

class OpeningIn(BaseModel):
    phone: str = Field(min_length=10, max_length=15)
    name: str | None = Field(default=None, max_length=80)
    amount_paise: int = Field(gt=0, le=10_000_000_00)
    on_date: date | None = None
    note: str | None = Field(default=None, max_length=160)


@router.post("/dues/opening", status_code=201)
def add_opening(body: OpeningIn, auth: Auth = Depends(require(Perm.approve)), db: Session = Depends(get_db)) -> dict:
    """What a customer already owed before the app (a manager or the owner enters it once)."""
    c = _customer_by_phone(db, auth.tenant_id, body.phone, body.name)
    e = CustomerDue(tenant_id=auth.tenant_id, customer_id=c.id, kind="opening", amount_paise=body.amount_paise,
                    on_date=body.on_date or business_date(), note=body.note, created_by=auth.user_id)
    db.add(e)
    db.flush()
    audit.record(db, auth.tenant_id, auth.user_id, "create", "customer_due", e.id, after={"kind": "opening", "amount": body.amount_paise, "phone": c.phone})
    return {"id": str(c.id), "balance_paise": balance(db, c)}


class ReceiveIn(BaseModel):
    amount_paise: int = Field(gt=0, le=10_000_000_00)
    mode: str = Field(pattern=r"^(cash|upi|card|bank)$")
    outlet_id: uuid.UUID
    note: str | None = Field(default=None, max_length=160)


@router.post("/dues/{customer_id}/receive", status_code=201)
def receive(customer_id: uuid.UUID, body: ReceiveIn, auth: Auth = Depends(require(Perm.billing)), db: Session = Depends(get_db)) -> dict:
    """The customer paid back (all or part). Cash goes into the open shift as cash-in."""
    from .services.billing import billing_shift
    c = db.scalar(select(Customer).where(Customer.id == customer_id).with_for_update())
    if c is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Customer not found")
    get_or_404(db, Outlet, body.outlet_id, "Outlet")
    ensure_outlet_access(db, auth, body.outlet_id)
    owed = balance(db, c)
    if body.amount_paise > owed:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            f"{c.name or c.phone} owes ₹{owed / 100:,.2f}. Take at most that, or add a correction first.")
    e = CustomerDue(tenant_id=auth.tenant_id, customer_id=c.id, outlet_id=body.outlet_id, kind="receipt",
                    amount_paise=body.amount_paise, mode=body.mode, on_date=business_date(), note=body.note, created_by=auth.user_id)
    if body.mode == "cash":
        role = auth.role.value if hasattr(auth.role, "value") else str(auth.role)
        shift = billing_shift(db, body.outlet_id, auth.user_id, role)
        if shift is None:
            raise HTTPException(status.HTTP_409_CONFLICT, "Open your shift first: cash received goes into the drawer")
        m = CashMovement(tenant_id=auth.tenant_id, shift_id=shift.id, kind="in", amount_paise=body.amount_paise, purpose="due",
                         paid_to=c.name or c.phone, reason=f"Due received: {c.name or c.phone}", created_by=auth.user_id)
        db.add(m)
        db.flush()
        e.shift_id, e.cash_movement_id = shift.id, m.id
    db.add(e)
    db.flush()
    audit.record(db, auth.tenant_id, auth.user_id, "create", "customer_due", e.id,
                 after={"kind": "receipt", "amount": body.amount_paise, "mode": body.mode, "phone": c.phone})
    return {"id": str(e.id), "balance_paise": owed - body.amount_paise}


class AdjustIn(BaseModel):
    amount_paise: int = Field(ge=-10_000_000_00, le=10_000_000_00)
    note: str = Field(min_length=3, max_length=160)


@router.post("/dues/{customer_id}/adjust", status_code=201)
def adjust(customer_id: uuid.UUID, body: AdjustIn, auth: Auth = Depends(require(Perm.approve)), db: Session = Depends(get_db)) -> dict:
    """A correction: + they owe more, - they owe less (with a reason)."""
    if body.amount_paise == 0:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Enter an amount")
    c = get_or_404(db, Customer, customer_id, "Customer")
    e = CustomerDue(tenant_id=auth.tenant_id, customer_id=c.id, kind="adjust", amount_paise=body.amount_paise,
                    on_date=business_date(), note=body.note, created_by=auth.user_id)
    db.add(e)
    db.flush()
    audit.record(db, auth.tenant_id, auth.user_id, "create", "customer_due", e.id, after={"kind": "adjust", "amount": body.amount_paise, "note": body.note})
    return {"balance_paise": balance(db, c)}


class VoidIn(BaseModel):
    reason: str = Field(min_length=3, max_length=160)


@router.post("/dues/entries/{entry_id}/void")
def void(entry_id: uuid.UUID, body: VoidIn, auth: Auth = Depends(require(Perm.approve)), db: Session = Depends(get_db)) -> dict:
    """Undo an entry made by mistake. A cash receipt can only be undone while its shift is open (the cash
    leaves the drawer count with it)."""
    from .models import Shift
    e = get_or_404(db, CustomerDue, entry_id, "Entry")
    if e.voided:
        return {"ok": True}
    if e.cash_movement_id:
        sh = db.get(Shift, e.shift_id) if e.shift_id else None
        if sh is None or sh.status != "open":
            raise HTTPException(status.HTTP_409_CONFLICT, "That cash was counted in a closed shift. Add a correction instead.")
        m = db.get(CashMovement, e.cash_movement_id)
        e.cash_movement_id = None
        db.flush()
        if m is not None:
            db.delete(m)
    e.voided, e.void_reason = True, body.reason
    audit.record(db, auth.tenant_id, auth.user_id, "void", "customer_due", e.id, after={"reason": body.reason})
    return {"ok": True}


# ------------------------------------------------------------------ Tally

def due_receipt_vouchers(db: Session, outlets, d1: date, d2: date, ledgers: dict, whole: bool):
    """Money a counter customer paid back: Receipt, Dr Cash / UPI / Card / Bank, Cr Credit Customers."""
    from .books import L
    from .core.tally import Voucher
    keep = {str(o) for o in outlets}
    mode_ledger = {"cash": L(ledgers, "cash"), "upi": L(ledgers, "upi"), "card": L(ledgers, "card"), "bank": L(ledgers, "bank")}
    names = {c.id: c.name or c.phone for c in db.scalars(select(Customer))}
    out = []
    for e in db.scalars(select(CustomerDue).where(CustomerDue.kind == "receipt", CustomerDue.voided.is_(False),
                                                  CustomerDue.on_date >= d1, CustomerDue.on_date <= d2).order_by(CustomerDue.created_at)):
        if not whole and str(e.outlet_id) not in keep:
            continue
        who = names.get(e.customer_id, "customer")
        v = Voucher("Receipt", e.on_date, f"DUE-{str(e.id)[:8]}", f"Due received from {who}", party=L(ledgers, "due"), payee=who)
        v.add(mode_ledger.get(e.mode or "cash", L(ledgers, "cash")), -e.amount_paise)   # Dr: money came in
        v.add(L(ledgers, "due"), e.amount_paise)                                          # Cr: they owe less
        out.append(v)
    return out
