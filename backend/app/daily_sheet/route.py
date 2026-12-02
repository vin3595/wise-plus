"""A saved daily sheet goes where Ease My Bill sent it (EMB's /daily-sheet/save):

  expenses on the sheet  → Petty expenses (paid from "Daily sheet cash"), with the category for each row;
                           MUMMY / BHAVESH / VINEET rows → "Family payouts"
  absent names           → Staff attendance: everyone else at the outlet was present that day
  advances               → an advance for that staff member
  Vijay Ras in / out     → read straight from saved sheets by the Vijay Ras page (nothing copied)

Saving the same date again first takes back what the earlier save made, so nothing is ever counted twice
(EMB's re-save fix). Names the app can't match to a staff member come back as warnings."""
from __future__ import annotations

import uuid

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..expenses.models import PettyExpense
from ..models import Tenant, User
from .constants import category_for_label
from .models import DailySheet

FAMILY = {"MUMMY", "BHAVESH", "VINEET"}
CATEGORY = {"inventory": "Inventory", "beverages": "Tea & snacks", "groceries": "Groceries", "local_purchases": "Local purchases",
            "marketing": "Marketing", "transport": "Transport", "utilities": "Gas & utilities", "salary": "Family payouts", "misc": "Other"}


def _rows(items) -> list[tuple[str, float, str | None]]:
    out = []
    for r in items or []:
        try:
            amt = float(r.get("amount") or 0)
        except (TypeError, ValueError):
            amt = 0
        name = str(r.get("name") or "").strip()
        if name and amt > 0:
            out.append((name, amt, (r.get("category") or "").strip() or None))
    return out


def category(label: str, chosen: str | None = None) -> str:
    if chosen:
        return chosen[:40]
    if label.strip().upper() in FAMILY:
        return "Family payouts"
    return CATEGORY.get(category_for_label(label)[0], "Other")


def unroute(db: Session, sheet: DailySheet) -> None:
    """Take back everything a saved sheet made (before a re-save, a replace or a discard)."""
    from ..staff.models import StaffTxn
    from ..staff.service import unmark_day
    if sheet.sheet_date is None:
        return
    db.execute(delete(PettyExpense).where(PettyExpense.outlet_id == sheet.outlet_id, PettyExpense.source == "sheet",
                                          PettyExpense.spent_on == sheet.sheet_date))
    same_day = select(DailySheet.id).where(DailySheet.outlet_id == sheet.outlet_id, DailySheet.sheet_date == sheet.sheet_date)
    db.execute(delete(StaffTxn).where(StaffTxn.sheet_id.in_(same_day)))
    unmark_day(db, sheet.sheet_date, sheet.outlet_id)
    db.flush()


def _actor(db: Session, sheet: DailySheet, user_id: uuid.UUID | None) -> uuid.UUID:
    if user_id or sheet.created_by:
        return user_id or sheet.created_by
    owner = db.scalar(select(User.id).where(User.tenant_id == sheet.tenant_id, User.role == "owner").limit(1))
    return owner


def route(db: Session, sheet: DailySheet, user_id: uuid.UUID | None = None) -> dict:
    """Send a saved sheet's rows to expenses, staff attendance and advances. Returns what was done, with warnings."""
    from ..staff.models import StaffMember, StaffTxn
    from ..staff.pay import month_of
    from ..staff.service import mark_day, match
    d, day = sheet.data or {}, sheet.sheet_date
    unroute(db, sheet)
    actor = _actor(db, sheet, user_id)
    done = {"expenses": 0, "expenses_paise": 0, "advances": 0, "advances_paise": 0, "present": 0, "absent": 0, "warnings": []}
    seen: set[str] = set()
    for name, amt, chosen in _rows(d.get("expenses")) + _rows(d.get("expense_payouts")):
        key = f"{name.upper()}|{amt}"
        if key in seen:                 # the payout rows can appear in both lists
            continue
        seen.add(key)
        paise = round(amt * 100)
        db.add(PettyExpense(id=uuid.uuid4(), tenant_id=sheet.tenant_id, outlet_id=sheet.outlet_id, spent_on=day, amount_paise=paise,
                            category=category(name, chosen), what=name.title()[:120], paid_from="sheet", source="sheet",
                            status="ok", created_by=actor))
        done["expenses"] += 1
        done["expenses_paise"] += paise
    has_staff = db.scalar(select(StaffMember.id).where(StaffMember.active.is_(True)).limit(1)) is not None
    if has_staff:
        absent_ids = set()
        for raw in d.get("absent") or []:
            s = match(db, str(raw), sheet.outlet_id)
            if s:
                absent_ids.add(s.id)
            else:
                done["warnings"].append(f"Absent “{raw}”: no staff member with that name (add it as their sheet name under Money › Staff & salary).")
        done["present"] = mark_day(db, day, sheet.outlet_id, absent_ids) - len(absent_ids)
        done["absent"] = len(absent_ids)
    elif d.get("absent"):
        done["warnings"].append("Absent names weren't recorded: add your staff under Money › Staff & salary first.")
    for name, amt, _ in _rows(d.get("advances")):
        s = match(db, name, sheet.outlet_id) if has_staff else None
        if not s:
            done["warnings"].append(f"Advance {name} ₹{amt:g}: no staff member with that name, so it wasn't recorded.")
            continue
        paise = round(amt * 100)
        db.add(StaffTxn(id=uuid.uuid4(), tenant_id=sheet.tenant_id, staff_id=s.id, month=month_of(day), kind="advance", amount_paise=paise,
                        method="cash", paid_on=day, note=f"Daily sheet {day.strftime('%d %b')}", sheet_id=sheet.id, created_by=actor))
        done["advances"] += 1
        done["advances_paise"] += paise
    db.flush()
    return done
