"""Merge two suppliers, or two stock items: everything that pointed at the one going away moves to the one kept."""
from __future__ import annotations

import uuid

from sqlalchemy import text
from sqlalchemy.orm import Session

from ..models import Purchase, StockItem, StockLevel, Supplier


class MergeError(ValueError):
    pass


def _refs(db: Session, table: str) -> list[tuple[str, str]]:
    """Every (table, column) with a foreign key to this table, found in the database itself."""
    rows = db.execute(text("""
        select c.conrelid::regclass::text, a.attname
        from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.contype = 'f' and c.confrelid = cast(:t as regclass)"""), {"t": table}).all()
    return [(t.strip('"'), col) for t, col in rows]


def _json_ids(db: Session, keep: uuid.UUID, drop: uuid.UUID) -> None:
    """Saved drafts and counts keep ids inside JSON: point those at the kept one too."""
    for tbl, col in (("scanned_bills", "draft"), ("stock_counts", "lines")):
        try:
            with db.begin_nested():
                db.execute(text(f"update {tbl} set {col} = replace({col}::text, :ds, :ks)::jsonb where {col}::text like :pat"),
                           {"ds": str(drop), "ks": str(keep), "pat": f"%{drop}%"})
        except Exception:  # noqa: BLE001 - table not in this edition
            pass


def _move(db: Session, table: str, skip: set[tuple[str, str]], keep: uuid.UUID, drop: uuid.UUID) -> None:
    for tbl, col in _refs(db, table):
        if (tbl, col) in skip:
            continue
        db.execute(text(f'update "{tbl}" set "{col}" = :k where "{col}" = :d'), {"k": keep, "d": drop})


def merge_suppliers(db: Session, keep_id: uuid.UUID, drop_id: uuid.UUID) -> Supplier:
    keep, drop = db.get(Supplier, keep_id), db.get(Supplier, drop_id)
    if keep is None or drop is None:
        raise MergeError("Supplier not found")
    if keep.id == drop.id:
        raise MergeError("Pick a different supplier to merge")
    keep.phone = keep.phone or drop.phone
    keep.gstin = keep.gstin or drop.gstin
    keep.is_active = True
    db.flush()
    _move(db, "suppliers", set(), keep.id, drop.id)
    _json_ids(db, keep.id, drop.id)          # a scanned bill still waiting to be checked
    db.execute(text("delete from suppliers where id = :d"), {"d": drop.id})
    db.flush()
    return keep


def merge_items(db: Session, keep_id: uuid.UUID, drop_id: uuid.UUID) -> StockItem:
    keep, drop = db.get(StockItem, keep_id), db.get(StockItem, drop_id)
    if keep is None or drop is None:
        raise MergeError("Stock item not found")
    if keep.id == drop.id:
        raise MergeError("Pick a different item to merge")
    if keep.unit != drop.unit:
        names = {"g": "grams", "ml": "ml", "pc": "pieces"}
        raise MergeError(f"{drop.name} is counted in {names[drop.unit]} and {keep.name} in {names[keep.unit]}. "
                         f"Change one so both use the same unit, then merge.")
    if keep.kind != drop.kind:
        raise MergeError(f"{drop.name if drop.kind == 'prep' else keep.name} is made here and the other is bought. "
                         "Only two bought items, or two made-here items, can be merged.")
    k, d = {"k": keep.id, "d": drop.id}, {"d": drop.id}
    # stock on hand: add it up per outlet (weighted average cost)
    for lv in db.query(StockLevel).filter(StockLevel.stock_item_id == drop.id).all():
        mine = db.get(StockLevel, {"outlet_id": lv.outlet_id, "stock_item_id": keep.id})
        if mine is None:
            db.execute(text("update stock_levels set stock_item_id = :k where stock_item_id = :d and outlet_id = :o"), {**k, "o": lv.outlet_id})
            continue
        q = mine.qty_m + lv.qty_m
        if mine.qty_m > 0 and lv.qty_m > 0 and q > 0:
            mine.cost_k = (mine.qty_m * mine.cost_k + lv.qty_m * lv.cost_k) // q
        elif lv.qty_m > 0 and mine.qty_m <= 0:
            mine.cost_k = lv.cost_k or mine.cost_k
        mine.qty_m = q
        mine.min_level_m = mine.min_level_m if mine.min_level_m is not None else lv.min_level_m
        db.delete(lv)
    db.flush()
    # recipes that use both: one line, quantities added
    db.execute(text("""update recipe_lines r set qty_m = r.qty_m + x.qty_m
                       from recipe_lines x where x.stock_item_id = :d and r.stock_item_id = :k
                       and r.owner_kind = x.owner_kind and r.owner_id = x.owner_id"""), k)
    db.execute(text("""delete from recipe_lines x using recipe_lines r where x.stock_item_id = :d and r.stock_item_id = :k
                       and r.owner_kind = x.owner_kind and r.owner_id = x.owner_id"""), k)
    # a made-here item's own recipe: keep the kept item's, else take the other one's
    has_own = db.execute(text("select 1 from recipe_lines where owner_kind = 'prep' and owner_id = :k limit 1"), k).first()
    if has_own:
        db.execute(text("delete from recipe_lines where owner_kind = 'prep' and owner_id = :d"), d)
    else:
        db.execute(text("update recipe_lines set owner_id = :k where owner_kind = 'prep' and owner_id = :d"), k)
    # the item's own details: fill the gaps from the other one
    units = {u["name"].strip().lower(): u for u in (keep.purchase_units or [])}
    for u in drop.purchase_units or []:
        units.setdefault(u["name"].strip().lower(), u)
    keep.purchase_units = list(units.values()) or None
    keep.locations = keep.locations or drop.locations
    keep.category = keep.category or drop.category
    keep.default_supplier_id = keep.default_supplier_id or drop.default_supplier_id
    keep.min_level_m = max(keep.min_level_m, drop.min_level_m)
    keep.reorder_qty_m = keep.reorder_qty_m or drop.reorder_qty_m
    keep.last_cost_k = keep.last_cost_k or drop.last_cost_k
    keep.is_active = True
    if not keep.barcode and drop.barcode:
        b, drop.barcode = drop.barcode, None
        db.flush()
        keep.barcode = b
    db.flush()
    _move(db, "stock_items", {("stock_levels", "stock_item_id")}, keep.id, drop.id)
    relabel_purchases(db, drop.id, keep)
    _json_ids(db, keep.id, drop.id)
    db.execute(text("delete from stock_items where id = :d"), d)
    db.flush()
    return keep


def relabel_purchases(db: Session, old_id: uuid.UUID, item: StockItem) -> int:
    """Saved purchase lines carry the item's id and name: point them at this item, under its current name
    (the name as printed on the bill stays in bill_name)."""
    from sqlalchemy import select
    from sqlalchemy.orm.attributes import flag_modified
    n = 0
    for p in db.scalars(select(Purchase).where(Purchase.lines.contains([{"stock_item_id": str(old_id)}]))):
        lines = [dict(ln) for ln in p.lines]
        for ln in lines:
            if ln.get("stock_item_id") == str(old_id):
                ln["stock_item_id"], ln["name"] = str(item.id), item.name
                n += 1
        p.lines = lines
        flag_modified(p, "lines")
    db.flush()
    return n
