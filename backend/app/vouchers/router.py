"""wise-plus: the CA's voucher register with the Section 40A(3) cash check (from Ease My Bill's vouchers).

Every payment, receipt and contra the business made, built from the money records the same way the Tally export
builds them (books.py), numbered in Tally style per type and month (PV-2611-0001), with Dr/Cr ledgers.

Section 40A(3) of the Income Tax Act: a business can't claim an expense paid in cash to one party on one day above
₹10,000 (₹35,000 for transport). Cash payments are added up per party (or expense head) per day and anything over
the limit is flagged, so the owner can pay by bank next time and the CA knows what to disallow.
Drawings, staff advances and moving money between cash, petty cash and bank are not expenses, so never flagged.
"""
from __future__ import annotations

import uuid
from collections import defaultdict
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core import tally
from ..core.permissions import Perm
from ..deps import Auth, get_db, require
from ..routers.accounts import _attach, _firm_outlets, get_accounts, vouchers_for
from ..routers.reports import _range
from .models import VoucherNo

router = APIRouter(prefix="/vouchers", tags=["vouchers"])

LIMIT = 1_000_000            # ₹10,000
TRANSPORT_LIMIT = 3_500_000  # ₹35,000
TRANSPORT = ("petrol", "diesel", "taxi", "rapido", "transport", "freight", "local", "auto", "tempo", "cartage")
TYPES = {   # code: (label, prefix)
    "cash_payment": ("Cash payment", "PV"), "bank_payment": ("Bank payment", "BP"), "salary": ("Salary", "SV"),
    "drawings": ("Drawings", "DV"), "advance": ("Staff advance", "LV"), "contra": ("Contra", "CV"),
    "receipt": ("Receipt", "RV"), "debit_note": ("Debit note", "DN"), "journal": ("Journal", "JV"),
}


def _classify(v: tally.Voucher, led: dict) -> tuple[str, bool]:
    """(type code, paid in cash)."""
    cash_ledgers = {tally.ledger_name(led, "cash"), "Petty Cash"}
    debits = [l for l, p in v.lines if p < 0]
    credits = [l for l, p in v.lines if p > 0]
    in_cash = any(c in cash_ledgers for c in credits)
    if v.kind == "Contra":
        return "contra", in_cash
    if v.kind == "Receipt":
        return "receipt", False
    if v.kind == "Debit Note":
        return "debit_note", False
    if v.kind != "Payment":
        return "journal", in_cash
    if tally.ledger_name(led, "drawings") in debits:
        return "drawings", in_cash
    if tally.ledger_name(led, "staff_advance") in debits:
        return "advance", in_cash
    if tally.ledger_name(led, "salary") in debits:
        return "salary", in_cash
    return ("cash_payment" if in_cash else "bank_payment"), in_cash


def _numbers(db: Session, auth: Auth, rows: list[dict]) -> None:
    """Give every voucher its number: the one it got before, else the next in its type-and-month series."""
    keys = [r["key"] for r in rows]
    have = {n.source_key: n for n in db.scalars(select(VoucherNo).where(VoucherNo.source_key.in_(keys)))} if keys else {}
    fresh = [r for r in rows if r["key"] not in have]
    if fresh:
        nxt: dict[str, int] = {}
        for r in fresh:
            stem = f"{TYPES[r['type']][1]}-{r['date'][2:4]}{r['date'][5:7]}-"
            if stem not in nxt:
                last = db.scalar(select(func.max(VoucherNo.number)).where(VoucherNo.number.like(stem + "%")))
                nxt[stem] = int(last.rsplit("-", 1)[1]) if last else 0
            nxt[stem] += 1
            n = VoucherNo(tenant_id=auth.tenant_id, source_key=r["key"], number=f"{stem}{nxt[stem]:04d}")
            db.add(n)
            have[r["key"]] = n
        try:
            db.flush()
        except IntegrityError:          # someone else numbered them at the same moment: use theirs
            db.rollback()
            raise HTTPException(status.HTTP_409_CONFLICT, "Vouchers were being numbered elsewhere. Open the page again.")
    for r in rows:
        r["number"], r["note"] = have[r["key"]].number, have[r["key"]].note


def register(db: Session, auth: Auth, d1: date, d2: date, outlet_id: uuid.UUID | None, gstin: str | None) -> tuple[list[dict], list, dict]:
    outlets, whole = _firm_outlets(db, auth, outlet_id, gstin)
    led = get_accounts(auth, db)["ledgers"]
    vs = []
    for kind in ("cash", "suppliers", "bank", "invoices"):
        vs += [v for v in vouchers_for(db, kind, outlets, whole, d1, d2, led)[0] if v.kind in ("Payment", "Receipt", "Contra", "Debit Note", "Journal")
               and not (kind == "invoices" and v.kind == "Debit Note")]
    vs.sort(key=lambda v: (v.day, v.number))
    rows = []
    for v in vs:
        code, in_cash = _classify(v, led)
        dr = [(l, -p) for l, p in v.lines if p < 0]
        cr = [(l, p) for l, p in v.lines if p > 0]
        amount = sum(p for _, p in dr)
        head = v.party or v.payee or (dr[0][0] if dr else "")
        rows.append({"key": v.number, "type": code, "type_label": TYPES[code][0], "date": v.day.isoformat(), "party": head,
                     "debit": [{"ledger": l, "paise": p} for l, p in dr], "credit": [{"ledger": l, "paise": p} for l, p in cr],
                     "amount_paise": amount, "mode": "Cash" if in_cash else ("—" if code in ("receipt", "debit_note") else "Bank"),
                     "narration": v.narration, "flag": None})
    # Section 40A(3): cash expenses per party (or head) per day
    totals: dict[tuple[str, str], int] = defaultdict(int)
    for r in rows:
        if r["type"] in ("cash_payment", "salary") and r["mode"] == "Cash":
            totals[(r["date"], r["party"].strip().lower())] += r["amount_paise"]
    disallowed = 0
    for r in rows:
        if r["type"] in ("cash_payment", "salary") and r["mode"] == "Cash":
            t = totals[(r["date"], r["party"].strip().lower())]
            limit = TRANSPORT_LIMIT if any(w in r["party"].lower() for w in TRANSPORT) else LIMIT
            if t > limit:
                r["flag"] = (f"Section 40A(3): ₹{t // 100:,} paid in cash to {r['party']} on this day, over the "
                             f"₹{limit // 100:,} limit. Not allowed as an expense; pay by bank or UPI above the limit.")
                disallowed += r["amount_paise"]
    _numbers(db, auth, rows)
    by_type: dict[str, dict] = {}
    for r in rows:
        b = by_type.setdefault(r["type"], {"type": r["type"], "label": r["type_label"], "count": 0, "paise": 0})
        b["count"] += 1
        b["paise"] += r["amount_paise"]
    summary = {"count": len(rows), "flagged": sum(1 for r in rows if r["flag"]), "disallowed_paise": disallowed,
               "cash_out_paise": sum(r["amount_paise"] for r in rows if r["mode"] == "Cash" and r["type"] != "contra"),
               "by_type": sorted(by_type.values(), key=lambda b: -b["paise"])}
    return rows, vs, summary


@router.get("")
def list_vouchers(date_from: date | None = None, date_to: date | None = None, outlet_id: uuid.UUID | None = None, gstin: str | None = None,
                  auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    d1, d2 = _range(date_from, date_to)
    if (d2 - d1).days > 400:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Pick at most a year at a time")
    rows, _, summary = register(db, auth, d1, d2, outlet_id, gstin)
    s = get_accounts(auth, db)
    return {"from": d1.isoformat(), "to": d2.isoformat(), "company": s["company_name"], "vouchers": rows, "summary": summary}


class NoteIn(BaseModel):
    number: str = Field(min_length=1, max_length=20)
    note: str | None = Field(default=None, max_length=300)


@router.put("/note")
def set_note(body: NoteIn, auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    n = db.scalar(select(VoucherNo).where(VoucherNo.number == body.number))
    if n is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such voucher")
    n.note = (body.note or "").strip() or None
    db.flush()
    return {"number": n.number, "note": n.note}


@router.get("/tally")
def tally_xml(date_from: date | None = None, date_to: date | None = None, outlet_id: uuid.UUID | None = None, gstin: str | None = None,
              auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> Response:
    """The register for Tally Prime, with the same voucher numbers as on the printed slips."""
    d1, d2 = _range(date_from, date_to)
    rows, vs, _ = register(db, auth, d1, d2, outlet_id, gstin)
    if not vs:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No vouchers in these dates")
    num = {r["key"]: r for r in rows}
    out = []
    for v in vs:
        r = num[v.number]
        v.number = r["number"]
        if r["note"]:
            v.narration = f"{v.narration} · {r['note']}"
        out.append(v.xml())
    company = get_accounts(auth, db)["company_name"]
    return _attach(tally.envelope(company, out).encode(), f"vouchers-{d1}-to-{d2}.xml", "application/xml")
