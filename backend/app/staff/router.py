"""wise-plus: Staff & payroll — people, attendance, advances, salary payments, payslips, full-attendance bonus."""
from __future__ import annotations

import re
import uuid
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.encoders import jsonable_encoder as J
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.permissions import Perm
from ..deps import Auth, get_db, live_check, require
from ..routers.common import get_or_404
from ..services import audit
from .models import StaffMember, StaffMonth, StaffTxn
from .pay import breakdown, days_in, month_of
from .service import month_row, summary

router = APIRouter(prefix="/staff", tags=["staff"], dependencies=[Depends(live_check)])
MONTH = r"^\d{4}-(0[1-9]|1[0-2])$"


class StaffIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    alias: str | None = Field(default=None, max_length=80)
    phone: str | None = Field(default=None, max_length=15)
    outlet_id: uuid.UUID | None = None
    monthly_salary_paise: int = Field(ge=0, le=100_000_000)
    working_days: int = Field(default=30, ge=1, le=31)
    paid_leaves: int = Field(default=0, ge=0, le=31)
    bonus_paise: int = Field(default=0, ge=0, le=10_000_000)
    upi_id: str | None = Field(default=None, max_length=80)
    joined_on: date | None = None
    opening_paise: int = Field(default=0, ge=-100_000_000, le=100_000_000)
    opening_on: date | None = None
    notes: str | None = Field(default=None, max_length=300)
    active: bool = True

    @field_validator("name", "alias", "upi_id", "notes", "phone")
    @classmethod
    def _strip(cls, v: str | None) -> str | None:
        return (v or "").strip() or None if v is not None else None


class MonthIn(BaseModel):
    days_worked: float | None = Field(default=None, ge=0, le=31)
    leave_dates: list[date] | None = None
    from_sheets: bool = False          # go back to counting from daily sheets
    notes: str | None = Field(default=None, max_length=300)


class TxnIn(BaseModel):
    kind: str = Field(pattern=r"^(advance|salary)$")
    amount_paise: int = Field(gt=0, le=100_000_000)
    method: str = Field(default="cash", pattern=r"^(cash|upi|bank|cheque)$")
    paid_on: date | None = None
    month: str | None = Field(default=None, pattern=MONTH)    # salary for which month (default: the month paid)
    reference: str | None = Field(default=None, max_length=60)
    note: str | None = Field(default=None, max_length=200)


def _out(s: StaffMember) -> dict:
    return {k: getattr(s, k) for k in ("id", "name", "alias", "phone", "outlet_id", "monthly_salary_paise", "working_days", "paid_leaves",
                                       "bonus_paise", "upi_id", "joined_on", "opening_paise", "opening_on", "notes", "active")}


def _txn(t: StaffTxn) -> dict:
    return {k: getattr(t, k) for k in ("id", "staff_id", "month", "kind", "amount_paise", "method", "paid_on", "reference", "note", "sheet_id", "created_at")}


def _this_month() -> str:
    return month_of(date.today())


@router.get("")
def list_staff(month: str | None = None, all: bool = False, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    month = month or _this_month()
    if not re.match(MONTH, month):
        raise HTTPException(400, "Month should look like 2026-11")
    people = db.scalars(select(StaffMember).order_by(StaffMember.active.desc(), StaffMember.name)).all()
    rows = [{**_out(s), "summary": summary(db, s, month), "all_time": summary(db, s, None)} for s in people if all or s.active]
    tot = lambda k: sum(r["summary"][k] for r in rows if r["active"])  # noqa: E731
    return {"month": month, "days_in_month": days_in(month), "staff": rows,
            "totals": {k: tot(k) for k in ("salary_due_paise", "advances_paise", "paid_paise", "balance_paise")}}


@router.post("", status_code=201)
def add_staff(body: StaffIn, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    s = StaffMember(id=uuid.uuid4(), tenant_id=auth.tenant_id, **body.model_dump())
    db.add(s)
    db.flush()
    audit.record(db, auth.tenant_id, auth.user_id, "create", "staff", s.id, J(None), J(_out(s)))
    return _out(s)


@router.put("/{staff_id}")
def edit_staff(staff_id: uuid.UUID, body: StaffIn, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    s = get_or_404(db, StaffMember, staff_id, "Staff member")
    before = _out(s)
    for k, v in body.model_dump().items():
        setattr(s, k, v)
    db.flush()
    audit.record(db, auth.tenant_id, auth.user_id, "update", "staff", s.id, J(before), J(_out(s)))
    return _out(s)


@router.get("/bonus")
def bonus_ledger(year: int | None = None, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    """Full-attendance bonus earned per person in a year, and what the incentive cost in all."""
    year = year or date.today().year
    people = {s.id: s for s in db.scalars(select(StaffMember))}
    out: dict = {sid: {"staff_id": sid, "name": s.name, "bonus_each_paise": s.bonus_paise, "months": [], "total_paise": 0} for sid, s in people.items()}
    for m in db.scalars(select(StaffMonth).where(StaffMonth.month.like(f"{year:04d}-%")).order_by(StaffMonth.month)):
        s = people.get(m.staff_id)
        if not s:
            continue
        b = breakdown(s.monthly_salary_paise, m.month, m.days_worked, s.paid_leaves, s.bonus_paise, s.working_days, s.joined_on)
        if b["bonus_paise"]:
            out[s.id]["months"].append(m.month)
            out[s.id]["total_paise"] += b["bonus_paise"]
    rows = sorted(out.values(), key=lambda r: -r["total_paise"])
    return {"year": year, "total_paise": sum(r["total_paise"] for r in rows), "staff": rows}


@router.get("/{staff_id}")
def staff_detail(staff_id: uuid.UUID, month: str | None = None, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    """One person: the month's attendance and salary working, money paid, and the balance since the start (payslip data)."""
    s = get_or_404(db, StaffMember, staff_id, "Staff member")
    month = month or _this_month()
    if not re.match(MONTH, month):
        raise HTTPException(400, "Month should look like 2026-11")
    txns = db.scalars(select(StaffTxn).where(StaffTxn.staff_id == s.id, StaffTxn.month == month).order_by(StaffTxn.paid_on, StaffTxn.created_at)).all()
    return {**_out(s), "summary": summary(db, s, month), "all_time": summary(db, s, None), "txns": [_txn(t) for t in txns]}


@router.put("/{staff_id}/months/{month}")
def set_month(staff_id: uuid.UUID, month: str, body: MonthIn, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    """Type the days worked (or the leave dates) for a month, or go back to counting from daily sheets."""
    if not re.match(MONTH, month):
        raise HTTPException(400, "Month should look like 2026-11")
    s = get_or_404(db, StaffMember, staff_id, "Staff member")
    row = month_row(db, s, month, create=True)
    dim = days_in(month)
    if body.from_sheets:
        row.typed = False
        row.days_worked = float(len(row.present_dates))
    elif body.leave_dates is not None:
        bad = [d for d in body.leave_dates if month_of(d) != month]
        if bad:
            raise HTTPException(400, f"{bad[0]} isn't in {month}")
        row.leave_dates = sorted({d.isoformat() for d in body.leave_dates})
        row.days_worked = float(dim - len(row.leave_dates))
        row.typed = True
    elif body.days_worked is not None:
        if body.days_worked > dim:
            raise HTTPException(400, f"{month} has only {dim} days")
        row.days_worked = float(body.days_worked)
        row.typed = True
    if body.notes is not None:
        row.notes = body.notes.strip() or None
    db.flush()
    return summary(db, s, month)


@router.post("/{staff_id}/txns", status_code=201)
def add_txn(staff_id: uuid.UUID, body: TxnIn, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    s = get_or_404(db, StaffMember, staff_id, "Staff member")
    day = body.paid_on or date.today()
    t = StaffTxn(id=uuid.uuid4(), tenant_id=auth.tenant_id, staff_id=s.id, month=body.month or month_of(day), kind=body.kind,
                 amount_paise=body.amount_paise, method=body.method, paid_on=day, reference=body.reference, note=body.note,
                 created_by=auth.user_id)
    db.add(t)
    db.flush()
    if t.method != "cash":                # its bank line already read? link it, so it counts once
        from ..banking.match import claim_for
        with db.begin_nested():
            claim_for(db, t.amount_paise, t.paid_on, money_in=False)
    audit.record(db, auth.tenant_id, auth.user_id, "create", "staff_txn", t.id, J(None), J(_txn(t)))
    return _txn(t)


@router.delete("/txns/{txn_id}")
def delete_txn(txn_id: uuid.UUID, auth: Auth = Depends(require(Perm.staff_manage)), db: Session = Depends(get_db)) -> dict:
    t = get_or_404(db, StaffTxn, txn_id, "Payment")
    if t.sheet_id:
        raise HTTPException(status.HTTP_409_CONFLICT, "This advance came from a daily sheet. Change it on the sheet (Money › Daily sheets).")
    audit.record(db, auth.tenant_id, auth.user_id, "delete", "staff_txn", t.id, J(_txn(t)), J(None))
    db.delete(t)
    return {"ok": True}
