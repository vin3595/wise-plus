"""wise-plus: the morning data check, across every business (run by deploy/plus/morning-check at 8:20 am).

    python -m app.health_check            → JSON {"problems": [...], "notes": [...], "yesterday": [...]}

Problems are things that should never happen (money that doesn't add up, a missing bill number); notes are
things a person should look at (bills waiting days to be checked, stock below zero). Read-only: it changes nothing."""
from __future__ import annotations

import json
import sys
from datetime import timedelta

from sqlalchemy import text

from .core.kds import business_date
from .db import system_session


def run() -> dict:
    today = business_date()
    yday = today - timedelta(days=1)
    week = today - timedelta(days=8)
    problems: list[str] = []
    notes: list[str] = []
    yesterday: list[dict] = []
    with system_session() as db:
        names = {str(i): n for i, n in db.execute(text("select id, name from tenants"))}
        q = lambda sql, **kw: db.execute(text(sql), kw).all()  # noqa: E731

        # 1. A paid bill's payments must add up to its total
        for tid, no, total, paid in q("""
                select b.tenant_id, b.invoice_no, b.total_paise, coalesce(sum(p.amount_paise), 0)
                from bills b left join payments p on p.bill_id = b.id
                where b.status = 'paid' and b.business_date >= :d group by b.id
                having coalesce(sum(p.amount_paise), 0) <> b.total_paise""", d=week):
            problems.append(f"{names.get(str(tid))}: bill {no} total ₹{total / 100:,.2f} but payments ₹{paid / 100:,.2f}")

        # 2. A bill's money must add up: gross - discount = taxable (+ GST + round off = total)
        for tid, no in q("""
                select tenant_id, invoice_no from bills where business_date >= :d and status = 'paid'
                and abs(taxable_paise + cgst_paise + sgst_paise + igst_paise + round_off_paise - total_paise) > 1""", d=week):
            problems.append(f"{names.get(str(tid))}: bill {no}'s GST and total don't add up")

        # 3. No gaps in bill numbers (a cancelled bill keeps its number, so a gap means a lost bill)
        for tid, outlet, fy, series, lo, hi, n in q("""
                select b.tenant_id, o.name, b.fy_start, b.series, min(b.seq), max(b.seq), count(*)
                from bills b join outlets o on o.id = b.outlet_id
                group by b.tenant_id, o.name, b.outlet_id, b.fy_start, b.series having max(b.seq) - min(b.seq) + 1 <> count(*)"""):
            problems.append(f"{names.get(str(tid))}: {outlet} bill numbers {lo}–{hi} have {hi - lo + 1 - n} missing")

        # 4. A purchase's total = amount + GST, and its lines add up to the amount
        for tid, no, amt, tax, tot, lines in q("""
                select tenant_id, invoice_no, amount_paise, tax_paise, total_paise,
                       (select coalesce(sum((l->>'amount_paise')::bigint), 0) from jsonb_array_elements(lines) l)
                from purchases where status = 'posted' and created_at >= now() - interval '8 days'"""):
            if abs(amt + tax - tot) > 200:
                problems.append(f"{names.get(str(tid))}: purchase bill {no or '(no number)'} amount + GST ≠ total")
            elif abs(lines - amt) > 200:
                problems.append(f"{names.get(str(tid))}: purchase bill {no or '(no number)'} lines don't add up to its amount")

        # 5. B2B invoices can't be paid more than they ask
        for tid, no in q("select tenant_id, number from inv_docs where status in ('issued','partial','paid') and paid_paise > receivable_paise"):
            problems.append(f"{names.get(str(tid))}: invoice {no} shows more paid than due")

        # 6. Saved daily sheets should have sent their lines on (expenses, attendance, advances)
        for tid, d in q("""select tenant_id, sheet_date from daily_sheets where status = 'saved' and not (data ? '_routed')
                           and updated_at >= '2026-12-02'"""):
            problems.append(f"{names.get(str(tid))}: the {d:%d %b} daily sheet is saved but its expenses weren't added")

        # Notes: worth a look, not wrong
        for tid, n in q("select tenant_id, count(*) from scanned_bills where status = 'pending' and created_at < now() - interval '3 days' group by tenant_id"):
            notes.append(f"{names.get(str(tid))}: {n} supplier bill{'s' if n != 1 else ''} waiting more than 3 days to be checked")
        for tid, n in q("select tenant_id, count(*) from daily_sheets where status = 'pending' and created_at < now() - interval '2 days' group by tenant_id"):
            notes.append(f"{names.get(str(tid))}: {n} daily sheet{'s' if n != 1 else ''} read but not saved for 2+ days")
        for tid, n in q("select tenant_id, count(*) from stock_levels where qty_m < 0 group by tenant_id"):
            notes.append(f"{names.get(str(tid))}: {n} stock item{'s' if n != 1 else ''} below zero (a purchase or count missing)")

        # Yesterday, per business that bills, and a business that usually bills but didn't
        for tid, bills, sales, cancelled in q("""
                select tenant_id, count(*) filter (where status = 'paid'), coalesce(sum(total_paise) filter (where status = 'paid'), 0),
                       count(*) filter (where status = 'cancelled') from bills where business_date = :d group by tenant_id""", d=yday):
            yesterday.append({"business": names.get(str(tid)), "bills": bills, "sales_paise": int(sales), "cancelled": cancelled})
        billed = {r["business"] for r in yesterday}
        for tid, days in q("""select tenant_id, count(distinct business_date) from bills
                              where business_date between :a and :b and status = 'paid' group by tenant_id""", a=yday - timedelta(days=7), b=yday - timedelta(days=1)):
            if days >= 5 and names.get(str(tid)) not in billed:
                problems.append(f"{names.get(str(tid))}: no bills at all yesterday (it billed on {days} of the 7 days before)")
    return {"date": str(today), "problems": problems, "notes": notes, "yesterday": yesterday}


if __name__ == "__main__":
    try:
        out = run()
    except Exception as e:  # noqa: BLE001 - the shell script reports it
        out = {"problems": [f"the data check itself failed: {type(e).__name__}: {str(e)[:200]}"], "notes": [], "yesterday": []}
    json.dump(out, sys.stdout, ensure_ascii=False)
