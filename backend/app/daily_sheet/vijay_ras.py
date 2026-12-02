"""Money › Vijay Ras: the month's in (from Vijay Ras Bhandar) and out (to Vijay Ras) from saved daily sheets, priced
with remembered rates, net amount, and settling the month (EMB's /vijay-ras/month and /settlement)."""
from __future__ import annotations

import re
import uuid
from collections import defaultdict
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.permissions import Perm
from ..deps import Auth, get_db, live_check, require
from .models import DailySheet, VrPrice, VrSettlement

router = APIRouter(prefix="/vijay-ras", tags=["vijay ras"], dependencies=[Depends(live_check)])
MONTH = r"^\d{4}-(0[1-9]|1[0-2])$"
SIDES = {"in": "vijay_ras_bhandar", "out": "vijay_ras"}


def _bounds(month: str) -> tuple[date, date]:
    y, m = (int(x) for x in month.split("-"))
    return date(y, m, 1), date(y + (m == 12), m % 12 + 1, 1)


def month_view(db: Session, month: str, outlet_id: uuid.UUID | None = None) -> dict:
    d1, d2 = _bounds(month)
    q = select(DailySheet).where(DailySheet.status == "saved", DailySheet.sheet_date >= d1, DailySheet.sheet_date < d2)
    if outlet_id:
        q = q.where(DailySheet.outlet_id == outlet_id)
    days, qty = [], {"in": defaultdict(float), "out": defaultdict(float)}
    for s in db.scalars(q.order_by(DailySheet.sheet_date)):
        row = {"date": s.sheet_date.isoformat(), "sheet_id": str(s.id), "in": [], "out": []}
        for side, key in SIDES.items():
            for r in (s.data or {}).get(key) or []:
                try:
                    n = float(r.get("amount") or 0)
                except (TypeError, ValueError):
                    n = 0
                name = str(r.get("name") or "").strip().upper()
                if name and n > 0:
                    row[side].append({"name": name, "qty": n})
                    qty[side][name] += n
        if row["in"] or row["out"]:
            days.append(row)
    prices = {(p.side, p.item): p.price_paise for p in db.scalars(select(VrPrice))}
    out = {"month": month, "days": days}
    for side in SIDES:
        lines = [{"name": n, "qty": round(q, 3), "price_paise": prices.get((side, n)), "amount_paise": round(q * prices.get((side, n), 0))}
                 for n, q in sorted(qty[side].items())]
        out[side] = lines
        out[f"{side}_paise"] = sum(x["amount_paise"] for x in lines)
        out[f"{side}_unpriced"] = [x["name"] for x in lines if x["price_paise"] is None]
    out["net_paise"] = out["in_paise"] - out["out_paise"]          # + we pay Vijay Ras Bhandar, − they pay us
    st = db.scalar(select(VrSettlement).where(VrSettlement.month == month))
    out["settled"] = None if st is None else {"in_paise": st.in_paise, "out_paise": st.out_paise, "net_paise": st.in_paise - st.out_paise,
                                              "note": st.note, "settled_at": st.settled_at.isoformat(),
                                              "changed": (st.in_paise, st.out_paise) != (out["in_paise"], out["out_paise"])}
    return out


@router.get("")
def get_month(month: str | None = None, outlet_id: uuid.UUID | None = None, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    month = month or date.today().strftime("%Y-%m")
    if not re.match(MONTH, month):
        raise HTTPException(400, "Month should look like 2026-11")
    return month_view(db, month, outlet_id)


class PricesIn(BaseModel):
    side: str = Field(pattern=r"^(in|out)$")
    prices: dict[str, int]          # item → paise per unit


@router.put("/prices")
def set_prices(body: PricesIn, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    have = {p.item: p for p in db.scalars(select(VrPrice).where(VrPrice.side == body.side))}
    for item, paise in body.prices.items():
        item = item.strip().upper()[:40]
        if not item or paise < 0 or paise > 100_000_000:
            raise HTTPException(400, f"Check the rate for {item or 'an item'}")
        if item in have:
            have[item].price_paise = paise
        else:
            db.add(VrPrice(id=uuid.uuid4(), tenant_id=auth.tenant_id, side=body.side, item=item, price_paise=paise))
    db.flush()
    return {"ok": True}


class SettleIn(BaseModel):
    month: str = Field(pattern=MONTH)
    note: str | None = Field(default=None, max_length=200)


@router.post("/settle")
def settle(body: SettleIn, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    v = month_view(db, body.month)
    if v["in_unpriced"] or v["out_unpriced"]:
        raise HTTPException(400, "Put a rate on every item first: " + ", ".join(v["in_unpriced"] + v["out_unpriced"]))
    st = db.scalar(select(VrSettlement).where(VrSettlement.month == body.month))
    if st is None:
        st = VrSettlement(id=uuid.uuid4(), tenant_id=auth.tenant_id, month=body.month, in_paise=0, out_paise=0, detail={})
        db.add(st)
    st.in_paise, st.out_paise, st.note, st.settled_by = v["in_paise"], v["out_paise"], body.note, auth.user_id
    st.detail = {"in": v["in"], "out": v["out"]}
    db.flush()
    return month_view(db, body.month)


@router.delete("/settle/{month}")
def reopen(month: str, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    st = db.scalar(select(VrSettlement).where(VrSettlement.month == month))
    if st:
        db.delete(st)
    return {"ok": True}
