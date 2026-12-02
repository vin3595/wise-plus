"""wise-plus: what needs the owner today (Home), and the Monday summary email (from Ease My Bill's dashboard and
weekly report). Each line only appears when its service is on and the person may act on it."""
from __future__ import annotations

import logging
import uuid
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import Boolean, ForeignKey, String, func, select
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, Session, mapped_column

from .core.kds import business_date
from .core.permissions import Perm
from .deps import Auth, get_db, require
from .models import Base, Bill, Purchase, Tenant, User

log = logging.getLogger("wise.attention")
router = APIRouter(tags=["attention"])


class WeeklyReport(Base):
    __tablename__ = "weekly_reports"
    tenant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    email: Mapped[str | None] = mapped_column(String(200))          # comma-separated; the owner's email when empty


def items(db: Session, tenant_id: uuid.UUID, can, has) -> list[dict]:
    """[{key, text, link, tone}] — tone: warn (act now) or info."""
    out: list[dict] = []
    today = business_date()
    if has("bills") and can(Perm.inventory_manage):
        from .purchases_ai.models import ScannedBill
        n = db.scalar(select(func.count()).select_from(ScannedBill).where(ScannedBill.status == "pending")) or 0
        if n:
            out.append({"key": "bills", "text": f"{n} supplier bill{'s' if n != 1 else ''} to check", "link": "/stock", "tone": "warn"})
    if (has("stock") or has("bills")) and can(Perm.costing_view):
        try:
            from .stockplus.prices import PriceWatch, compute_alerts
            w = db.get(PriceWatch, tenant_id)
            if w is None or w.enabled:
                ups = compute_alerts(db, tenant_id, 14)["increases"]
                if ups:
                    names = ", ".join(x["name"] for x in ups[:3])
                    out.append({"key": "prices", "text": f"{len(ups)} item{'s' if len(ups) != 1 else ''} bought dearer than last time: {names}", "link": "/stock", "tone": "warn"})
        except Exception:  # noqa: BLE001
            log.exception("attention: prices")
    if can(Perm.billing):
        from .expenses.models import RecurringExpense
        from .expenses.router import _period
        due = [r for r in db.scalars(select(RecurringExpense).where(RecurringExpense.active.is_(True)))
               if r.last_period != _period(r, today)[0] and today >= _period(r, today)[1]]
        if due:
            out.append({"key": "recurring", "text": f"Due now: {', '.join(r.label for r in due[:3])}{'…' if len(due) > 3 else ''} ({sum(r.amount_paise for r in due) / 100:,.0f} ₹)",
                        "link": "/expenses", "tone": "warn"})
    if has("invoices") and can(Perm.invoices_manage):
        from .invoicing.models import InvDoc
        late = [d for d in db.scalars(select(InvDoc).where(InvDoc.status.in_(("issued", "partial")), InvDoc.doc_type.in_(("invoice", "debit_note"))))
                if (d.due_date or d.doc_date) < today]
        if late:
            amt = sum(d.receivable_paise - d.paid_paise for d in late)
            out.append({"key": "receivables", "text": f"₹{amt / 100:,.0f} overdue from {len({d.customer_id for d in late})} business customer{'s' if len({d.customer_id for d in late}) != 1 else ''}",
                        "link": "/invoices", "tone": "warn"})
    if has("sheets") and can(Perm.reports_view):
        from .daily_sheet.models import DailySheet
        pend = db.scalar(select(func.count()).select_from(DailySheet).where(DailySheet.status == "pending")) or 0
        if pend:
            out.append({"key": "sheets", "text": f"{pend} daily sheet{'s' if pend != 1 else ''} read but not saved", "link": "/sheets", "tone": "warn"})
        yday = today - timedelta(days=1)
        if not db.scalar(select(DailySheet.id).where(DailySheet.status == "saved", DailySheet.sheet_date == yday).limit(1)) and \
                db.scalar(select(DailySheet.id).where(DailySheet.status == "saved").limit(1)):
            out.append({"key": "sheet_missing", "text": f"No daily sheet saved for {yday:%d %b}", "link": "/sheets", "tone": "info"})
    if has("stock") and can(Perm.inventory_manage):
        from .stockplus.lots import PrepLot
        soon = db.scalar(select(func.count()).select_from(PrepLot).where(PrepLot.left_m > 0, PrepLot.expires_on.is_not(None),
                                                                         PrepLot.expires_on <= today + timedelta(days=1))) or 0
        if soon:
            out.append({"key": "lots", "text": f"{soon} prep lot{'s' if soon != 1 else ''} expired or expiring by tomorrow", "link": "/stock", "tone": "warn"})
    return out


@router.get("/home/attention")
def attention(auth: Auth = Depends(require(Perm.menu_view)), db: Session = Depends(get_db)) -> list[dict]:
    from .modules import enabled
    mods = set(enabled(auth.tenant_id))
    return items(db, auth.tenant_id, auth.can, lambda m: m in mods)


# ------------------------------------------------------------------ Monday summary email

def week_text(db: Session, tenant_id: uuid.UUID, end: date) -> tuple[str, str, str]:
    """(subject, text, html) for the 7 days to `end`."""
    from .expenses.models import PettyExpense
    from .modules import enabled
    start = end - timedelta(days=6)
    t = db.get(Tenant, tenant_id)
    sales = db.scalar(select(func.coalesce(func.sum(Bill.total_paise), 0)).where(Bill.status == "paid", Bill.business_date >= start, Bill.business_date <= end)) or 0
    nbills = db.scalar(select(func.count()).select_from(Bill).where(Bill.status == "paid", Bill.business_date >= start, Bill.business_date <= end)) or 0
    prev = db.scalar(select(func.coalesce(func.sum(Bill.total_paise), 0)).where(Bill.status == "paid", Bill.business_date >= start - timedelta(days=7),
                                                                              Bill.business_date < start)) or 0
    bought = db.scalar(select(func.coalesce(func.sum(Purchase.total_paise), 0)).where(Purchase.status == "posted", Purchase.invoice_date >= start, Purchase.invoice_date <= end)) or 0
    spent = db.scalar(select(func.coalesce(func.sum(PettyExpense.amount_paise), 0)).where(PettyExpense.status == "ok", PettyExpense.spent_on >= start, PettyExpense.spent_on <= end)) or 0
    rs = lambda p: f"₹{int(p) / 100:,.0f}"  # noqa: E731
    lines = [(f"Sales", f"{rs(sales)} in {nbills} bills" + (f" ({(sales - prev) * 100 // prev:+d}% on the week before)" if prev else "")),
             ("Supplier bills", rs(bought)), ("Petty expenses", rs(spent))]
    mods = set(enabled(tenant_id))
    if "invoices" in mods:
        from .invoicing.models import InvDoc
        owed = sum(d.receivable_paise - d.paid_paise for d in db.scalars(select(InvDoc).where(InvDoc.status.in_(("issued", "partial")), InvDoc.doc_type.in_(("invoice", "debit_note")))))
        lines.append(("Business customers owe", rs(owed)))
    todo = [x["text"] for x in items(db, tenant_id, lambda p: True, lambda m: m in mods)]
    subject = f"{t.name}: week of {start:%d %b} – {end:%d %b}"
    text = subject + "\n\n" + "\n".join(f"{a}: {b}" for a, b in lines) + ("\n\nNeeds you:\n" + "\n".join(f"• {x}" for x in todo) if todo else "") + \
        "\n\nOpen Ease My Bill: https://www.easemybill.com/"
    esc = lambda s: str(s).replace("&", "&amp;").replace("<", "&lt;")  # noqa: E731
    html = (f"<div style='font-family:system-ui,sans-serif;max-width:520px'><h2 style='margin:0 0 8px'>{esc(t.name)}</h2>"
            f"<p style='color:#666'>Week of {start:%d %b} – {end:%d %b}</p><table style='width:100%;border-collapse:collapse'>"
            + "".join(f"<tr><td style='padding:6px 0;border-bottom:1px solid #eee'>{esc(a)}</td><td style='text-align:right;border-bottom:1px solid #eee'><b>{esc(b)}</b></td></tr>" for a, b in lines)
            + "</table>" + (("<h3>Needs you</h3><ul>" + "".join(f"<li>{esc(x)}</li>" for x in todo) + "</ul>") if todo else "")
            + "<p><a href='https://www.easemybill.com/'>Open Ease My Bill</a></p></div>")
    return subject, text, html


def _to(db: Session, tenant_id: uuid.UUID, cfg: WeeklyReport) -> list[str]:
    if cfg.email:
        return [e.strip() for e in cfg.email.split(",") if "@" in e]
    return [u.email for u in db.scalars(select(User).where(User.tenant_id == tenant_id, User.role == "owner", User.is_active, User.email.is_not(None))) if u.email]


def send_weekly(end: date) -> int:
    """Mondays, from the nightly run: last week's summary to every business that switched it on."""
    from .db import system_session, tenant_session
    from .services.otp import send_mail
    with system_session() as db:
        cfgs = [(c.tenant_id, c.email) for c in db.scalars(select(WeeklyReport).where(WeeklyReport.enabled.is_(True)))]
    sent = 0
    for tid, _ in cfgs:
        try:
            with tenant_session(tid) as db:
                cfg = db.get(WeeklyReport, tid)
                to = _to(db, tid, cfg)
                subject, text, html = week_text(db, tid, end)
            for addr in to:
                send_mail(addr, subject, text, html)
                sent += 1
        except Exception:  # noqa: BLE001
            log.exception("weekly report for %s", tid)
    return sent


class WeeklyIn(BaseModel):
    enabled: bool
    email: str | None = Field(default=None, max_length=200)


@router.get("/tenant/weekly-report")
def get_weekly(auth: Auth = Depends(require(Perm.reports_view)), db: Session = Depends(get_db)) -> dict:
    c = db.get(WeeklyReport, auth.tenant_id) or WeeklyReport(tenant_id=auth.tenant_id, enabled=False)
    return {"enabled": c.enabled, "email": c.email, "to": _to(db, auth.tenant_id, c)}


@router.put("/tenant/weekly-report")
def put_weekly(body: WeeklyIn, test: bool = False, auth: Auth = Depends(require(Perm.tenant_settings)), db: Session = Depends(get_db)) -> dict:
    c = db.get(WeeklyReport, auth.tenant_id)
    if c is None:
        c = WeeklyReport(tenant_id=auth.tenant_id)
        db.add(c)
    c.enabled, c.email = body.enabled, (body.email or "").strip() or None
    db.flush()
    to = _to(db, auth.tenant_id, c)
    if test:
        from .config import get_settings
        if not to:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "No email to send to: add one, or add the owner's email under Users")
        if not (get_settings().mail_user and get_settings().mail_password):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Email isn't set up on this server yet")
        from .services.otp import send_mail
        subject, text, html = week_text(db, auth.tenant_id, business_date() - timedelta(days=1))
        try:
            for addr in to:
                send_mail(addr, "[Sample] " + subject, text, html)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The email couldn't be sent. Check the mail settings.") from e
    return {"enabled": c.enabled, "email": c.email, "to": to, "sent": bool(test)}
