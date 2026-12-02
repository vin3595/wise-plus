"""wise-plus: production lots (from Ease My Bill's production & barcode lots).

Every batch made in-house (Stock › Prep) gets a lot: a number (L-261202-0003), an EAN-13 barcode the counter's
scanner reads, the date made, an expiry date and what is left of it. Labels are printed from the app; scanning a
label shows the lot (what it is, when it expires)."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import BigInteger, Date, DateTime, ForeignKey, Index, Integer, String, func, select
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, Session, mapped_column

from ..core.kds import business_date
from ..core.permissions import Perm
from ..deps import Auth, ensure_outlet_access, get_db, require
from ..models import Base, StockItem, pk, tenant_fk

router = APIRouter(prefix="/inventory/lots", tags=["lots"])


class PrepLot(Base):
    __tablename__ = "prep_lots"
    __table_args__ = (Index("uq_prep_lot_no", "tenant_id", "lot_no", unique=True), Index("uq_prep_lot_code", "tenant_id", "barcode", unique=True))
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    outlet_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("outlets.id"), nullable=False)
    stock_item_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("stock_items.id"), nullable=False)
    lot_no: Mapped[str] = mapped_column(String(20), nullable=False)
    barcode: Mapped[str] = mapped_column(String(13), nullable=False)
    made_on: Mapped[date] = mapped_column(Date, nullable=False)
    expires_on: Mapped[date | None] = mapped_column(Date)
    made_m: Mapped[int] = mapped_column(BigInteger, nullable=False)
    left_m: Mapped[int] = mapped_column(BigInteger, nullable=False)
    cost_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    prep_ref: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))     # the stock moves of the batch
    note: Mapped[str | None] = mapped_column(String(200))
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


def _ean(d12: str) -> str:
    s = sum(int(c) * (3 if i % 2 else 1) for i, c in enumerate(d12))
    return d12 + str((10 - s % 10) % 10)


def create_lot(db: Session, tenant_id: uuid.UUID, outlet_id: uuid.UUID, item: StockItem, made_m: int, cost_paise: int,
               prep_ref: uuid.UUID, user_id: uuid.UUID | None, shelf_days: int | None) -> PrepLot:
    """Number and barcode the batch: 29 (in-store code) + YYMMDD + the day's 4-digit sequence + check digit."""
    today = business_date()
    stem = today.strftime("%y%m%d")
    n = (db.scalar(select(func.count()).select_from(PrepLot).where(PrepLot.lot_no.like(f"L-{stem}-%"))) or 0) + 1
    if shelf_days is None:          # the item's last lot: same shelf life
        last = db.scalar(select(PrepLot).where(PrepLot.stock_item_id == item.id, PrepLot.expires_on.is_not(None)).order_by(PrepLot.created_at.desc()).limit(1))
        shelf_days = (last.expires_on - last.made_on).days if last else None
    lot = PrepLot(tenant_id=tenant_id, outlet_id=outlet_id, stock_item_id=item.id, lot_no=f"L-{stem}-{n:04d}", barcode=_ean(f"29{stem}{n:04d}"),
                  made_on=today, expires_on=today + timedelta(days=shelf_days) if shelf_days else None, made_m=made_m, left_m=made_m,
                  cost_paise=cost_paise, prep_ref=prep_ref, created_by=user_id)
    db.add(lot)
    db.flush()
    return lot


def lot_out(lot: PrepLot, item: StockItem | None, costs: bool = False) -> dict:
    today = business_date()
    out = {"id": str(lot.id), "lot_no": lot.lot_no, "barcode": lot.barcode, "stock_item_id": str(lot.stock_item_id),
           "name": item.name if item else "?", "unit": item.unit if item else "", "made_on": lot.made_on.isoformat(),
           "expires_on": lot.expires_on.isoformat() if lot.expires_on else None, "made_m": lot.made_m, "left_m": lot.left_m,
           "expired": bool(lot.expires_on and lot.expires_on < today), "days_left": (lot.expires_on - today).days if lot.expires_on else None,
           "note": lot.note, "outlet_id": str(lot.outlet_id)}
    if costs:
        out["cost_paise"] = lot.cost_paise
    return out


@router.get("")
def list_lots(outlet_id: uuid.UUID, stock_item_id: uuid.UUID | None = None, open_only: bool = True,
              auth: Auth = Depends(require(Perm.inventory_manage)), db: Session = Depends(get_db)) -> list[dict]:
    ensure_outlet_access(db, auth, outlet_id)
    q = select(PrepLot).where(PrepLot.outlet_id == outlet_id).order_by(PrepLot.created_at.desc()).limit(200)
    if stock_item_id:
        q = q.where(PrepLot.stock_item_id == stock_item_id)
    if open_only:
        q = q.where(PrepLot.left_m > 0)
    lots = list(db.scalars(q))
    items = {i.id: i for i in db.scalars(select(StockItem).where(StockItem.id.in_({l.stock_item_id for l in lots})))} if lots else {}
    return [lot_out(l, items.get(l.stock_item_id), auth.can(Perm.costing_view)) for l in lots]


@router.get("/scan/{code}")
def scan_lot(code: str, auth: Auth = Depends(require(Perm.stock_count)), db: Session = Depends(get_db)) -> dict:
    """A scanned label (barcode) or a typed lot number."""
    c = code.strip().upper()
    lot = db.scalar(select(PrepLot).where((PrepLot.barcode == c) | (PrepLot.lot_no == c)))
    if lot is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No lot with that code")
    ensure_outlet_access(db, auth, lot.outlet_id)
    return lot_out(lot, db.get(StockItem, lot.stock_item_id), auth.can(Perm.costing_view))


class AdjustIn(BaseModel):
    left_m: int = Field(ge=0)
    note: str | None = Field(default=None, max_length=200)


@router.post("/{lot_id}/adjust")
def adjust_lot(lot_id: uuid.UUID, body: AdjustIn, auth: Auth = Depends(require(Perm.inventory_manage)), db: Session = Depends(get_db)) -> dict:
    """What is left of the lot (used up, or the rest thrown away: record that as wastage in Prep & wastage)."""
    lot = db.get(PrepLot, lot_id)
    if lot is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Lot not found")
    ensure_outlet_access(db, auth, lot.outlet_id)
    lot.left_m = min(body.left_m, lot.made_m)
    lot.note = (body.note or "").strip() or lot.note
    db.flush()
    return lot_out(lot, db.get(StockItem, lot.stock_item_id), auth.can(Perm.costing_view))
