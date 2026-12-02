"""Attendance from daily sheets, name matching, and the money summary per person."""
from __future__ import annotations

import re
import uuid
from datetime import date

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .models import StaffMember, StaffMonth, StaffTxn
from .pay import breakdown, month_of


def _norm(s: str | None) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def match(db: Session, name: str, outlet_id: uuid.UUID | None = None) -> StaffMember | None:
    """The staff member a name on the sheet means: exact name or alias first, else the one name containing it."""
    key = _norm(name)
    if not key:
        return None
    people = [s for s in db.scalars(select(StaffMember).where(StaffMember.active.is_(True)))
              if outlet_id is None or s.outlet_id in (None, outlet_id)]
    for s in people:
        if key in (_norm(s.name), _norm(s.alias)):
            return s
    near = [s for s in people if any(k and (key in k or k in key) for k in (_norm(s.name), _norm(s.alias)))]
    return near[0] if len(near) == 1 else None


def month_row(db: Session, staff: StaffMember, month: str, create: bool = False) -> StaffMonth | None:
    row = db.scalar(select(StaffMonth).where(StaffMonth.staff_id == staff.id, StaffMonth.month == month))
    if row is None and create:
        row = StaffMonth(id=uuid.uuid4(), tenant_id=staff.tenant_id, staff_id=staff.id, month=month,
                         present_dates=[], leave_dates=[], days_worked=0, typed=False)
        db.add(row)
        db.flush()
    return row


def mark_day(db: Session, day: date, outlet_id: uuid.UUID, absent_ids: set[uuid.UUID]) -> int:
    """A saved daily sheet: everyone at this outlet who isn't absent was present that day (EMB's rule). Saving the
    same date again just rewrites that day. Months whose days were typed by hand are left alone."""
    month, iso, n = month_of(day), day.isoformat(), 0
    for s in db.scalars(select(StaffMember).where(StaffMember.active.is_(True))):
        if s.outlet_id not in (None, outlet_id):
            continue
        row = month_row(db, s, month, create=True)
        if row.typed:
            continue
        present = [d for d in row.present_dates if d != iso]
        leave = [d for d in row.leave_dates if d != iso]
        if s.id in absent_ids:
            leave.append(iso)
        else:
            present.append(iso)
        row.present_dates, row.leave_dates = sorted(set(present)), sorted(set(leave))
        row.days_worked = float(len(row.present_dates))
        n += 1
    return n


def unmark_day(db: Session, day: date, outlet_id: uuid.UUID) -> None:
    """A sheet taken back: that day no longer counts either way."""
    iso = day.isoformat()
    for row in db.scalars(select(StaffMonth).where(StaffMonth.month == month_of(day), StaffMonth.typed.is_(False))):
        if iso in row.present_dates or iso in row.leave_dates:
            row.present_dates = [d for d in row.present_dates if d != iso]
            row.leave_dates = [d for d in row.leave_dates if d != iso]
            row.days_worked = float(len(row.present_dates))


def summary(db: Session, s: StaffMember, month: str | None) -> dict:
    """One person's money for a month, or since the start (month=None, opening balance included)."""
    q = select(StaffTxn.kind, func.coalesce(func.sum(StaffTxn.amount_paise), 0)).where(StaffTxn.staff_id == s.id)
    if month:
        q = q.where(StaffTxn.month == month)
    paid = {k: int(v) for k, v in db.execute(q.group_by(StaffTxn.kind))}
    if month:
        row = month_row(db, s, month)
        b = breakdown(s.monthly_salary_paise, month, row.days_worked if row else 0, s.paid_leaves, s.bonus_paise, s.working_days, s.joined_on)
        due, opening = b["salary_paise"], 0
        extra = {**b, "present_dates": row.present_dates if row else [], "leave_dates": row.leave_dates if row else [],
                 "typed": bool(row and row.typed), "notes": row.notes if row else None}
    else:
        due = sum(breakdown(s.monthly_salary_paise, r.month, r.days_worked, s.paid_leaves, s.bonus_paise, s.working_days, s.joined_on)["salary_paise"]
                  for r in db.scalars(select(StaffMonth).where(StaffMonth.staff_id == s.id)))
        opening, extra = s.opening_paise, {}
    adv, sal = paid.get("advance", 0), paid.get("salary", 0)
    return {"month": month, "salary_due_paise": due, "advances_paise": adv, "paid_paise": sal, "opening_paise": opening,
            "balance_paise": due + opening - adv - sal, **extra}
