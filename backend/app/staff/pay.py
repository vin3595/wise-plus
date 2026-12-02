"""Salary for a month, exactly as Ease My Bill worked it out (see models.py)."""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta, timezone


def days_in(month: str) -> int:
    y, m = (int(x) for x in month.split("-"))
    return calendar.monthrange(y, m)[1]


def today_ist() -> date:
    return (datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)).date()


def counted_days(month: str, joined_on: date | None = None, today: date | None = None) -> int:
    """Days of the month that count for attendance: not days still to come, not days before the person joined."""
    dim = days_in(month)
    y, m = (int(x) for x in month.split("-"))
    first, last = date(y, m, 1), date(y, m, dim)
    today = today or today_ist()
    end = min(last, today)
    start = max(first, joined_on) if joined_on else first
    return max(0, (end - start).days + 1)


def breakdown(salary_paise: int, month: str, days_worked: float, paid_leaves: int, bonus_paise: int, working_days: int = 30,
              joined_on: date | None = None, today: date | None = None) -> dict:
    dim = days_in(month)
    counted = counted_days(month, joined_on, today)
    contract = working_days if working_days and working_days > 0 else 30
    worked = max(0.0, min(float(days_worked or 0), float(counted)))
    per_day = salary_paise / contract
    leaves = round(counted - worked, 2)
    y, m = (int(x) for x in month.split("-"))
    month_over = (today or today_ist()) >= date(y, m, dim)
    paid_used = min(leaves, float(paid_leaves or 0))
    unpaid = max(0.0, leaves - paid_used)
    unused = max(0.0, float(paid_leaves or 0) - leaves)
    base = round(per_day * (worked + paid_used))
    bonus = int(bonus_paise or 0) if leaves == 0 and worked > 0 and month_over else 0
    return {"days_in_month": dim, "days_counted": counted, "month_over": month_over, "days_worked": worked, "per_day_paise": round(per_day), "leaves": leaves,
            "paid_leaves_used": paid_used, "unpaid_leaves": unpaid, "unused_leaves": unused,
            "base_paise": base, "bonus_paise": bonus, "salary_paise": base + bonus}


def month_of(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"
