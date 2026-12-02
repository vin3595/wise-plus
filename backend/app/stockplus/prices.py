"""wise-plus: purchase prices (from Ease My Bill's alerts, item history, vendor page and merge suggestions).

- Price alerts: a stock item bought dearer (or cheaper) than the time before, by more than the owner's limit.
- Price history of one stock item: every purchase, what it cost per kg / litre / piece, from which supplier.
- Supplier insights: spend by month, top items, bill count and size.
- Merge suggestions: stock items or suppliers whose names look like the same thing written twice.

Prices are worked out from saved purchases (each line keeps its quantity in the item's base unit), so nothing is
stored twice; only the owner's limits and dismissed alerts are kept."""
from __future__ import annotations

import re
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta
from difflib import SequenceMatcher

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, func, select
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, Session, mapped_column

from ..core.permissions import Perm
from ..deps import Auth, get_db, require
from ..models import Base, Purchase, StockItem, Supplier, pk, tenant_fk

router = APIRouter(prefix="/inventory", tags=["prices"])


class PriceWatch(Base):
    __tablename__ = "price_watch"
    tenant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    inc_bp: Mapped[int] = mapped_column(Integer, default=1000, nullable=False)    # alert when 10% dearer
    dec_bp: Mapped[int] = mapped_column(Integer, default=1000, nullable=False)    # … or 10% cheaper


class PriceAlertDismissed(Base):
    __tablename__ = "price_alert_dismissed"
    __table_args__ = (Index("uq_price_dismissed", "tenant_id", "purchase_id", "stock_item_id", unique=True),)
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    purchase_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    stock_item_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


def _per(unit: str) -> tuple[str, int]:
    """Price shown per kg / litre (base g / ml), else per base unit."""
    u = (unit or "").lower()
    return ("kg", 1000) if u == "g" else ("l", 1000) if u == "ml" else (u or "unit", 1)


def _buys(db: Session, item_ids: set[uuid.UUID] | None = None, since: date | None = None) -> dict[uuid.UUID, list[dict]]:
    """Every saved purchase line by stock item, oldest first, with its price per base unit (paise × 1000)."""
    q = select(Purchase).where(Purchase.status == "posted").order_by(Purchase.invoice_date, Purchase.created_at)
    if since:
        q = q.where(Purchase.invoice_date >= since)
    sups = {s.id: s.name for s in db.scalars(select(Supplier))}
    out: dict[uuid.UUID, list[dict]] = defaultdict(list)
    for p in db.scalars(q):
        for ln in p.lines or []:
            try:
                iid = uuid.UUID(ln["stock_item_id"])
            except (KeyError, ValueError, TypeError):
                continue
            if item_ids is not None and iid not in item_ids:
                continue
            base = int(ln.get("base_m") or 0)
            amt = int(ln.get("amount_paise") or 0)
            if base <= 0 or amt <= 0:
                continue
            out[iid].append({"purchase_id": str(p.id), "date": p.invoice_date.isoformat(), "supplier": sups.get(p.supplier_id),
                             "supplier_id": str(p.supplier_id) if p.supplier_id else None, "invoice_no": p.invoice_no,
                             "qty_m": ln.get("qty_m"), "unit": ln.get("unit"), "amount_paise": amt, "gst_bp": ln.get("gst_bp", 0),
                             "k_per_base": amt * 1_000_000 // base})      # paise per base unit, × 1000
    return out


def _watch(db: Session, tenant_id: uuid.UUID) -> PriceWatch:
    w = db.get(PriceWatch, tenant_id)
    if w is None:
        w = PriceWatch(tenant_id=tenant_id, enabled=True, inc_bp=1000, dec_bp=1000)
        db.add(w)
        db.flush()
    return w


@router.get("/prices/alerts")
def price_alerts(days: int = 90, auth: Auth = Depends(require(Perm.costing_view)), db: Session = Depends(get_db)) -> dict:
    """Purchases in the last `days` where an item cost more (or less) than the time before by more than the limit."""
    return compute_alerts(db, auth.tenant_id, days)


def compute_alerts(db: Session, tenant_id: uuid.UUID, days: int = 90) -> dict:
    w = _watch(db, tenant_id)
    days = max(7, min(days, 365))
    since = date.today() - timedelta(days=days)
    items = {i.id: i for i in db.scalars(select(StockItem))}
    gone = {(str(d.purchase_id), str(d.stock_item_id)) for d in db.scalars(select(PriceAlertDismissed))}
    ups, downs, dismissed = [], [], []
    for iid, rows in _buys(db).items():
        it = items.get(iid)
        if it is None:
            continue
        per, mult = _per(it.unit)
        for prev, cur in zip(rows, rows[1:]):
            if cur["date"] < since.isoformat() or not prev["k_per_base"]:
                continue
            change = (cur["k_per_base"] - prev["k_per_base"]) * 10000 // prev["k_per_base"]
            if not ((change > 0 and change >= w.inc_bp) or (change < 0 and -change >= w.dec_bp)):
                continue
            a = {"stock_item_id": str(iid), "name": it.name, "per": per, "date": cur["date"], "purchase_id": cur["purchase_id"],
                 "supplier": cur["supplier"], "invoice_no": cur["invoice_no"], "change_bp": change,
                 "price_paise": cur["k_per_base"] * mult // 1000, "before_paise": prev["k_per_base"] * mult // 1000,
                 "before_date": prev["date"], "before_supplier": prev["supplier"],
                 "extra_paise": (cur["k_per_base"] - prev["k_per_base"]) * (cur["amount_paise"] * 1000 // max(1, cur["k_per_base"])) // 1000}
            if (cur["purchase_id"], str(iid)) in gone:
                dismissed.append(a)
            else:
                (ups if change > 0 else downs).append(a)
    key = lambda a: (a["date"], abs(a["change_bp"]))  # noqa: E731
    return {"settings": {"enabled": w.enabled, "inc_bp": w.inc_bp, "dec_bp": w.dec_bp}, "days": days,
            "increases": sorted(ups, key=key, reverse=True), "decreases": sorted(downs, key=key, reverse=True),
            "dismissed": sorted(dismissed, key=key, reverse=True)}


class WatchIn(BaseModel):
    enabled: bool = True
    inc_bp: int = Field(default=1000, ge=100, le=10000)
    dec_bp: int = Field(default=1000, ge=100, le=10000)


@router.put("/prices/settings")
def price_settings(body: WatchIn, auth: Auth = Depends(require(Perm.inventory_manage)), db: Session = Depends(get_db)) -> dict:
    w = _watch(db, auth.tenant_id)
    w.enabled, w.inc_bp, w.dec_bp = body.enabled, body.inc_bp, body.dec_bp
    db.flush()
    return {"enabled": w.enabled, "inc_bp": w.inc_bp, "dec_bp": w.dec_bp}


class DismissIn(BaseModel):
    alerts: list[tuple[uuid.UUID, uuid.UUID]] = Field(min_length=1, max_length=500)   # (purchase_id, stock_item_id)
    restore: bool = False


@router.post("/prices/alerts/dismiss")
def dismiss(body: DismissIn, auth: Auth = Depends(require(Perm.costing_view)), db: Session = Depends(get_db)) -> dict:
    have = {(d.purchase_id, d.stock_item_id): d for d in db.scalars(select(PriceAlertDismissed))}
    for pid, iid in body.alerts:
        if body.restore and (pid, iid) in have:
            db.delete(have[(pid, iid)])
        elif not body.restore and (pid, iid) not in have:
            db.add(PriceAlertDismissed(tenant_id=auth.tenant_id, purchase_id=pid, stock_item_id=iid))
    db.flush()
    return {"ok": True}


def check_purchase(db: Session, p: Purchase) -> int:
    """After a bill is saved: an owner alert (in the app, no SMS) for each item bought dearer than the time before
    by more than the limit. Never stops the bill being saved."""
    w = db.get(PriceWatch, p.tenant_id)
    if w is not None and not w.enabled:
        return 0
    limit = w.inc_bp if w else 1000
    from ..services.alerts import raise_alert
    ids = set()
    for ln in p.lines or []:
        try:
            ids.add(uuid.UUID(ln["stock_item_id"]))
        except (KeyError, ValueError, TypeError):
            pass
    if not ids:
        return 0
    items = {i.id: i for i in db.scalars(select(StockItem).where(StockItem.id.in_(ids)))}
    raised = 0
    for iid, rows in _buys(db, ids).items():
        mine = [i for i, r in enumerate(rows) if r["purchase_id"] == str(p.id)]
        if not mine or mine[0] == 0:
            continue
        cur, prev = rows[mine[0]], rows[mine[0] - 1]
        if not prev["k_per_base"]:
            continue
        change = (cur["k_per_base"] - prev["k_per_base"]) * 10000 // prev["k_per_base"]
        if change >= limit and iid in items:
            per, mult = _per(items[iid].unit)
            text = (f"{items[iid].name} bought {change / 100:.0f}% dearer: ₹{cur['k_per_base'] * mult / 100000:,.2f}/{per}"
                    f" (was ₹{prev['k_per_base'] * mult / 100000:,.2f} on {prev['date']})" + (f" from {cur['supplier']}" if cur["supplier"] else ""))
            raised += raise_alert(db, p.tenant_id, p.outlet_id, "price", text, f"{p.id}:{iid}", sms_too=False)
    return raised


@router.get("/items/{item_id}/prices")
def item_prices(item_id: uuid.UUID, auth: Auth = Depends(require(Perm.costing_view)), db: Session = Depends(get_db)) -> dict:
    """Every purchase of one stock item: date, supplier, quantity and price per kg / litre / piece."""
    it = db.get(StockItem, item_id)
    if it is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Stock item not found")
    per, mult = _per(it.unit)
    rows = _buys(db, {item_id}).get(item_id, [])
    out = [{**r, "price_paise": r["k_per_base"] * mult // 1000} for r in rows]
    for r in out:
        r.pop("k_per_base", None)
    prices = [r["price_paise"] for r in out]
    by_sup: dict[str, list[int]] = defaultdict(list)
    for r in out:
        by_sup[r["supplier"] or "No supplier"].append(r["price_paise"])
    return {"id": str(it.id), "name": it.name, "per": per, "purchases": out,
            "last_paise": prices[-1] if prices else None, "lowest_paise": min(prices) if prices else None,
            "highest_paise": max(prices) if prices else None, "average_paise": sum(prices) // len(prices) if prices else None,
            "by_supplier": sorted([{"supplier": k, "times": len(v), "average_paise": sum(v) // len(v), "last_paise": v[-1]} for k, v in by_sup.items()],
                                  key=lambda s: s["average_paise"])}


@router.get("/suppliers/{supplier_id}/insights")
def supplier_insights(supplier_id: uuid.UUID, auth: Auth = Depends(require(Perm.inventory_manage)), db: Session = Depends(get_db)) -> dict:
    """Spend with a supplier by month (12 months), what is bought from them most, and how often."""
    s = db.get(Supplier, supplier_id)
    if s is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Supplier not found")
    today = date.today()
    start = date(today.year - (1 if today.month < 12 else 0), (today.month % 12) + 1, 1)
    bills = list(db.scalars(select(Purchase).where(Purchase.supplier_id == supplier_id, Purchase.status == "posted").order_by(Purchase.invoice_date)))
    months: dict[str, int] = {}
    m = start
    while m <= today:
        months[m.strftime("%Y-%m")] = 0
        m = date(m.year + (m.month == 12), m.month % 12 + 1, 1)
    items: dict[str, dict] = {}
    for p in bills:
        k = p.invoice_date.strftime("%Y-%m")
        if k in months:
            months[k] += p.total_paise
        for ln in p.lines or []:
            r = items.setdefault(ln.get("stock_item_id") or ln.get("name"), {"name": ln.get("name"), "stock_item_id": ln.get("stock_item_id"), "amount_paise": 0, "times": 0})
            r["amount_paise"] += int(ln.get("amount_paise") or 0)
            r["times"] += 1
    total = sum(p.total_paise for p in bills)
    return {"id": str(s.id), "name": s.name, "gstin": s.gstin, "bills": len(bills), "total_paise": total,
            "average_bill_paise": total // len(bills) if bills else 0, "first": bills[0].invoice_date.isoformat() if bills else None,
            "last": bills[-1].invoice_date.isoformat() if bills else None,
            "months": [{"month": k, "total_paise": v} for k, v in months.items()],
            "top_items": sorted(items.values(), key=lambda r: -r["amount_paise"])[:10]}


_NOISE = re.compile(r"\b(pvt|private|ltd|limited|and|the|co|company|enterprises?|traders?|store|stores|general|agency|agencies|&)\b")


def _norm(name: str) -> str:
    s = re.sub(r"[^a-z0-9 ]", " ", (name or "").lower())
    return re.sub(r"\s+", " ", _NOISE.sub(" ", s)).strip()


def _similar(a: str, b: str) -> float:
    na, nb = _norm(a), _norm(b)
    if not na or not nb:
        return 0.0
    if na == nb or (len(na) >= 4 and (na in nb or nb in na)):
        return 1.0
    ta, tb = set(na.split()), set(nb.split())
    jac = len(ta & tb) / len(ta | tb) if ta | tb else 0
    return max(SequenceMatcher(None, na, nb).ratio(), jac)


@router.get("/merge-suggestions")
def merge_suggestions(auth: Auth = Depends(require(Perm.inventory_manage)), db: Session = Depends(get_db)) -> dict:
    """Stock items (same kind of unit) and suppliers whose names look like the same one written twice
    (Ease My Bill's cluster suggestions). The one with more purchases is suggested as the one to keep."""
    used: dict[str, int] = defaultdict(int)
    sup_used: dict[uuid.UUID, int] = defaultdict(int)
    for p in db.scalars(select(Purchase).where(Purchase.status == "posted")):
        if p.supplier_id:
            sup_used[p.supplier_id] += 1
        for ln in p.lines or []:
            used[ln.get("stock_item_id") or ""] += 1
    family = lambda u: {"g": "w", "kg": "w", "ml": "v", "l": "v"}.get((u or "").lower(), (u or "").lower())  # noqa: E731
    items = [i for i in db.scalars(select(StockItem).where(StockItem.is_active.is_(True)))]
    pairs = []
    for i, a in enumerate(items):
        for b in items[i + 1:]:
            if a.kind != b.kind or family(a.unit) != family(b.unit):
                continue
            sc = _similar(a.name, b.name)
            if sc >= 0.86:
                keep, drop = (a, b) if used[str(a.id)] >= used[str(b.id)] else (b, a)
                pairs.append({"keep": {"id": str(keep.id), "name": keep.name, "unit": keep.unit, "purchases": used[str(keep.id)]},
                              "drop": {"id": str(drop.id), "name": drop.name, "unit": drop.unit, "purchases": used[str(drop.id)]}, "score": round(sc, 2)})
    sups = [s for s in db.scalars(select(Supplier).where(Supplier.is_active.is_(True)))]
    spairs = []
    for i, a in enumerate(sups):
        for b in sups[i + 1:]:
            if a.gstin and b.gstin and a.gstin.strip().upper() != b.gstin.strip().upper():
                continue                       # different GSTINs: different businesses
            sc = 1.0 if (a.gstin and b.gstin and a.gstin.strip().upper() == b.gstin.strip().upper()) else _similar(a.name, b.name)
            if sc >= 0.86:
                keep, drop = (a, b) if sup_used[a.id] >= sup_used[b.id] else (b, a)
                spairs.append({"keep": {"id": str(keep.id), "name": keep.name, "bills": sup_used[keep.id]},
                               "drop": {"id": str(drop.id), "name": drop.name, "bills": sup_used[drop.id]}, "score": round(sc, 2)})
    return {"items": sorted(pairs, key=lambda p: -p["score"])[:50], "suppliers": sorted(spairs, key=lambda p: -p["score"])[:50]}
