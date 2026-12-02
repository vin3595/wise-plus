# Ported unchanged from Ease My Bill (receipt-analyzer/backend/daily_sheet_export.py).
"""Excel export for the Daily Sheet Scanner.

Ports the 7-tab workbook that the standalone Shakewallah Ledger app used to
produce. Given a list of ``daily_sheets`` records (single day or a full month
of days), this module builds an in-memory ``.xlsx`` with these sheets:

    1. Cash In/Out    — per-day denomination breakdown + totals
    2. Expenses       — every routed expense row
    3. Vijay Ras In/Out — incoming (Bhandar) + outgoing quantities
    4. Absent         — absent-staff roster per day
    5. Advance        — staff advances given per day
    6. Dues           — customer dues captured per day
    7. Master         — one-row-per-day rollup summary

The builder is intentionally UI-agnostic: it accepts already-loaded daily
sheet dicts, plus the associated staff name lookup, so the ``server.py``
endpoint stays a thin controller.
"""
from __future__ import annotations

from io import BytesIO
from typing import Dict, Iterable, List, Any

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter


# ─────────────────────────────────────────────────────────────────────────────
# Styling helpers
# ─────────────────────────────────────────────────────────────────────────────
_HEADER_FILL = PatternFill(start_color="0F766E", end_color="0F766E", fill_type="solid")
_HEADER_FONT = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
_TOTAL_FONT = Font(name="Calibri", size=11, bold=True)
_CENTER = Alignment(horizontal="center", vertical="center")
_LEFT = Alignment(horizontal="left", vertical="center")
_RIGHT = Alignment(horizontal="right", vertical="center")


def _write_header(ws, headers: List[str]) -> None:
    for col_idx, label in enumerate(headers, start=1):
        cell = ws.cell(row=1, column=col_idx, value=label)
        cell.font = _HEADER_FONT
        cell.fill = _HEADER_FILL
        cell.alignment = _CENTER
    ws.row_dimensions[1].height = 22
    ws.freeze_panes = "A2"


def _autosize(ws, min_width: int = 10, max_width: int = 40) -> None:
    """Rough auto-column-width based on max string length in each column."""
    for col_idx, col_cells in enumerate(ws.columns, start=1):
        best = min_width
        for c in col_cells:
            if c.value is None:
                continue
            best = max(best, min(max_width, len(str(c.value)) + 2))
        ws.column_dimensions[get_column_letter(col_idx)].width = best


def _num(v: Any) -> float:
    """Best-effort numeric conversion — anything non-numeric becomes 0.0."""
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


# ─────────────────────────────────────────────────────────────────────────────
# Individual sheet builders
# ─────────────────────────────────────────────────────────────────────────────
def _build_cash_sheet(ws, sheets: List[dict]) -> None:
    ws.title = "Cash In-Out"
    headers = [
        "Date",
        # Cash In columns
        "In 500", "In 200", "In 100", "In 50", "In 20", "In 10", "In Coins", "Cash In Total",
        # Cash Out columns
        "Out 500", "Out 200", "Out 100", "Out 50", "Out 20", "Out 10", "Out Coins", "Cash Out Total",
        # Raw cash flow difference (In − Out). NOTE: This is NOT the "Net Cash"
        # figure — see the Master tab for the owner-defined formula that also
        # accounts for expenses and advances.
        "Cash Diff (In−Out)",
    ]
    _write_header(ws, headers)

    total_in = 0.0
    total_out = 0.0
    row_idx = 2
    for s in sheets:
        ci = s.get("cash_in") or {}
        co = s.get("cash_out") or {}
        ci_total = _num(ci.get("total"))
        co_total = _num(co.get("total"))
        total_in += ci_total
        total_out += co_total
        row = [
            s.get("date"),
            int(_num(ci.get("d500"))), int(_num(ci.get("d200"))), int(_num(ci.get("d100"))),
            int(_num(ci.get("d50"))),  int(_num(ci.get("d20"))),  int(_num(ci.get("d10"))),
            _num(ci.get("coins")), ci_total,
            int(_num(co.get("d500"))), int(_num(co.get("d200"))), int(_num(co.get("d100"))),
            int(_num(co.get("d50"))),  int(_num(co.get("d20"))),  int(_num(co.get("d10"))),
            _num(co.get("coins")), co_total,
            ci_total - co_total,
        ]
        for col_idx, val in enumerate(row, start=1):
            ws.cell(row=row_idx, column=col_idx, value=val)
        row_idx += 1

    # Grand total row
    if len(sheets) > 1:
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        ws.cell(row=row_idx, column=9, value=total_in).font = _TOTAL_FONT
        ws.cell(row=row_idx, column=17, value=total_out).font = _TOTAL_FONT
        ws.cell(row=row_idx, column=18, value=total_in - total_out).font = _TOTAL_FONT

    _autosize(ws, min_width=8, max_width=16)


def _build_expenses_sheet(ws, sheets: List[dict]) -> None:
    """Pivoted expenses layout (Sprint 2026-07 rewrite).

    Rows   → dates
    Cols   → distinct expense items encountered across ALL sheets
    Cells  → amount for that (date, item) pair (0 if the item didn't appear
             that day)
    Last col → row total
    Last row → column totals

    New items encountered on later dates simply get a new column appended
    at the right — matching the user's "if new heading comes then make a
    new column otherwise keep stacking below" requirement.
    """
    ws.title = "Expenses"

    # Discover the full column set in FIRST-SEEN order (so day 1's items
    # anchor the leftmost columns, later new items append rightward).
    col_order: List[str] = []
    col_index: Dict[str, int] = {}

    def _key(name: str, category: str, is_payout: bool) -> str:
        # Payouts get a suffix so they don't collide with a real expense
        # of the same name.
        suffix = "  [Payout]" if is_payout else ""
        return (name or "—").strip().upper() + suffix

    # Pass 1 — build the column list AND collect a flat map:
    # {(date, col_key) -> amount}. Sum if the same item appears twice on
    # the same date (rare but legitimate — e.g. two Blinkit runs).
    cells: Dict[tuple, float] = {}
    for s in sheets:
        date_ = s.get("date") or ""
        for e in (s.get("expenses") or []):
            k = _key(e.get("name") or "", e.get("category_label") or "", False)
            if k not in col_index:
                col_index[k] = len(col_order)
                col_order.append(k)
            cells[(date_, k)] = cells.get((date_, k), 0.0) + _num(e.get("amount"))
        for e in (s.get("expense_payouts") or []):
            k = _key(e.get("name") or "", "Payout", True)
            if k not in col_index:
                col_index[k] = len(col_order)
                col_order.append(k)
            cells[(date_, k)] = cells.get((date_, k), 0.0) + _num(e.get("amount"))

    header = ["Date"] + col_order + ["Total"]
    _write_header(ws, header)

    # Pass 2 — write one row per date.
    dates = [s.get("date") or "" for s in sheets]
    col_totals: Dict[str, float] = {k: 0.0 for k in col_order}
    row_idx = 2
    for date_ in dates:
        ws.cell(row=row_idx, column=1, value=date_)
        row_sum = 0.0
        for j, k in enumerate(col_order, start=2):
            v = cells.get((date_, k), 0.0)
            if v:
                ws.cell(row=row_idx, column=j, value=v).alignment = _RIGHT
                col_totals[k] += v
                row_sum += v
        ws.cell(row=row_idx, column=len(header), value=row_sum).alignment = _RIGHT
        row_idx += 1

    # Footer — grand total row.
    if dates:
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        grand = 0.0
        for j, k in enumerate(col_order, start=2):
            c = ws.cell(row=row_idx, column=j, value=col_totals[k])
            c.font = _TOTAL_FONT
            c.alignment = _RIGHT
            grand += col_totals[k]
        c = ws.cell(row=row_idx, column=len(header), value=grand)
        c.font = _TOTAL_FONT
        c.alignment = _RIGHT

    _autosize(ws, min_width=10, max_width=18)


def _build_vijay_ras_sheet(ws, sheets: List[dict]) -> None:
    """Pivoted Vijay Ras In/Out layout (Sprint 2026-07 rewrite).

    Rows → dates
    Cols → items, prefixed with their direction:
             "IN · BADAAM", "OUT · BADAAM" (kept as separate columns so
             stock movement is unambiguous)
    Cells → quantity for that (date, direction, item)
    """
    ws.title = "Vijay Ras In-Out"
    col_order: List[str] = []
    col_index: Dict[str, int] = {}
    cells: Dict[tuple, float] = {}

    def _add(date_: str, direction: str, name: str, qty: float) -> None:
        key = f"{direction} · {(name or '—').strip().upper()}"
        if key not in col_index:
            col_index[key] = len(col_order)
            col_order.append(key)
        cells[(date_, key)] = cells.get((date_, key), 0.0) + qty

    for s in sheets:
        date_ = s.get("date") or ""
        for row in (s.get("vijay_ras_bhandar") or []):
            _add(date_, "IN", row.get("name") or "", _num(row.get("amount")))
        for row in (s.get("vijay_ras") or []):
            _add(date_, "OUT", row.get("name") or "", _num(row.get("amount")))

    header = ["Date"] + col_order
    _write_header(ws, header)
    row_idx = 2
    for s in sheets:
        date_ = s.get("date") or ""
        ws.cell(row=row_idx, column=1, value=date_)
        for j, key in enumerate(col_order, start=2):
            v = cells.get((date_, key), 0.0)
            if v:
                ws.cell(row=row_idx, column=j, value=v).alignment = _RIGHT
        row_idx += 1
    _autosize(ws, min_width=10, max_width=22)


def _build_absent_sheet(ws, sheets: List[dict], staff_by_id: Dict[str, str]) -> None:
    """Pivoted Absent/Leaves layout (Sprint 2026-07).

    Rows → dates, Columns → staff names, Cells → 1 (marks that day off),
    Rightmost column → total leaves for the day.
    Footer TOTAL row → total leaves per staff across all sheets.
    """
    ws.title = "Absent"
    col_order: List[str] = []
    col_index: Dict[str, int] = {}
    cells: Dict[tuple, int] = {}
    for s in sheets:
        date_ = s.get("date") or ""
        for a in (s.get("absent") or []):
            if isinstance(a, dict):
                name = a.get("name") or staff_by_id.get(a.get("matched_staff_id") or "", "")
            else:
                name = str(a or "")
            name = (name or "—").strip().upper()
            if not name:
                continue
            if name not in col_index:
                col_index[name] = len(col_order)
                col_order.append(name)
            cells[(date_, name)] = cells.get((date_, name), 0) + 1

    header = ["Date"] + col_order + ["Total"]
    _write_header(ws, header)

    row_idx = 2
    col_totals = {k: 0 for k in col_order}
    for s in sheets:
        date_ = s.get("date") or ""
        ws.cell(row=row_idx, column=1, value=date_)
        row_sum = 0
        for j, k in enumerate(col_order, start=2):
            v = cells.get((date_, k), 0)
            if v:
                ws.cell(row=row_idx, column=j, value=v).alignment = _RIGHT
                col_totals[k] += v
                row_sum += v
        ws.cell(row=row_idx, column=len(header), value=row_sum).alignment = _RIGHT
        row_idx += 1

    if sheets and col_order:
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        grand = 0
        for j, k in enumerate(col_order, start=2):
            c = ws.cell(row=row_idx, column=j, value=col_totals[k])
            c.font = _TOTAL_FONT
            c.alignment = _RIGHT
            grand += col_totals[k]
        c = ws.cell(row=row_idx, column=len(header), value=grand)
        c.font = _TOTAL_FONT
        c.alignment = _RIGHT
    _autosize(ws, min_width=8, max_width=18)


def _build_advance_sheet(ws, sheets: List[dict], staff_by_id: Dict[str, str]) -> None:
    """Pivoted Staff Advance layout (Sprint 2026-07).

    Rows → dates, Columns → staff names, Cells → advance amount that day.
    Rightmost column → total advances for the day.
    Footer TOTAL row → total advances per staff across all sheets.
    """
    ws.title = "Advance"
    col_order: List[str] = []
    col_index: Dict[str, int] = {}
    cells: Dict[tuple, float] = {}
    for s in sheets:
        date_ = s.get("date") or ""
        for adv in (s.get("advances") or []):
            name = adv.get("name") or staff_by_id.get(adv.get("matched_staff_id") or "", "")
            name = (name or "—").strip().upper()
            if name not in col_index:
                col_index[name] = len(col_order)
                col_order.append(name)
            cells[(date_, name)] = cells.get((date_, name), 0.0) + _num(adv.get("amount"))

    header = ["Date"] + col_order + ["Total"]
    _write_header(ws, header)

    row_idx = 2
    col_totals = {k: 0.0 for k in col_order}
    for s in sheets:
        date_ = s.get("date") or ""
        ws.cell(row=row_idx, column=1, value=date_)
        row_sum = 0.0
        for j, k in enumerate(col_order, start=2):
            v = cells.get((date_, k), 0.0)
            if v:
                ws.cell(row=row_idx, column=j, value=v).alignment = _RIGHT
                col_totals[k] += v
                row_sum += v
        ws.cell(row=row_idx, column=len(header), value=row_sum).alignment = _RIGHT
        row_idx += 1

    if sheets and col_order:
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        grand = 0.0
        for j, k in enumerate(col_order, start=2):
            c = ws.cell(row=row_idx, column=j, value=col_totals[k])
            c.font = _TOTAL_FONT
            c.alignment = _RIGHT
            grand += col_totals[k]
        c = ws.cell(row=row_idx, column=len(header), value=grand)
        c.font = _TOTAL_FONT
        c.alignment = _RIGHT
    _autosize(ws, min_width=10, max_width=18)


def _build_dues_sheet(ws, sheets: List[dict]) -> None:
    """Pivoted Dues layout (Sprint 2026-07). Party as column, date as row."""
    ws.title = "Dues"
    col_order: List[str] = []
    col_index: Dict[str, int] = {}
    cells: Dict[tuple, float] = {}
    for s in sheets:
        date_ = s.get("date") or ""
        for d in (s.get("dues") or []):
            name = (d.get("name") or "—").strip().upper()
            if name not in col_index:
                col_index[name] = len(col_order)
                col_order.append(name)
            cells[(date_, name)] = cells.get((date_, name), 0.0) + _num(d.get("amount"))

    header = ["Date"] + col_order + ["Total"]
    _write_header(ws, header)

    row_idx = 2
    col_totals = {k: 0.0 for k in col_order}
    for s in sheets:
        date_ = s.get("date") or ""
        ws.cell(row=row_idx, column=1, value=date_)
        row_sum = 0.0
        for j, k in enumerate(col_order, start=2):
            v = cells.get((date_, k), 0.0)
            if v:
                ws.cell(row=row_idx, column=j, value=v).alignment = _RIGHT
                col_totals[k] += v
                row_sum += v
        ws.cell(row=row_idx, column=len(header), value=row_sum).alignment = _RIGHT
        row_idx += 1

    if sheets and col_order:
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        grand = 0.0
        for j, k in enumerate(col_order, start=2):
            c = ws.cell(row=row_idx, column=j, value=col_totals[k])
            c.font = _TOTAL_FONT
            c.alignment = _RIGHT
            grand += col_totals[k]
        c = ws.cell(row=row_idx, column=len(header), value=grand)
        c.font = _TOTAL_FONT
        c.alignment = _RIGHT
    _autosize(ws, min_width=10, max_width=18)


def _build_master_sheet(ws, sheets: List[dict], staff_by_id: Dict[str, str]) -> None:
    ws.title = "Master"
    _write_header(ws, [
        "Date",
        "Cash In", "Cash Out",
        # Owner-defined Net Cash formula (2026-07):
        #   (Cash Out + Expenses + Advances) − Cash In
        "Net Cash [(Out+Exp+Adv)−In]",
        "Expenses Total",
        "Advances Total",
        "Absent Count",
        "Vijay Ras In Items", "Vijay Ras Out Items",
        "Dues Total",
        "Notes",
    ])

    row_idx = 2
    grand_ci = grand_co = grand_exp = grand_adv = grand_dues = 0.0
    grand_absent = 0
    for s in sheets:
        ci_total = _num((s.get("cash_in") or {}).get("total"))
        co_total = _num((s.get("cash_out") or {}).get("total"))
        exp_total = sum(_num(e.get("amount")) for e in (s.get("expenses") or []))
        exp_total += sum(_num(e.get("amount")) for e in (s.get("expense_payouts") or []))
        adv_total = sum(_num(a.get("amount")) for a in (s.get("advances") or []))
        dues_total = sum(_num(d.get("amount")) for d in (s.get("dues") or []))
        absent_count = len(s.get("absent") or [])
        vr_in_count = len(s.get("vijay_ras_bhandar") or [])
        vr_out_count = len(s.get("vijay_ras") or [])
        grand_ci += ci_total
        grand_co += co_total
        grand_exp += exp_total
        grand_adv += adv_total
        grand_dues += dues_total
        grand_absent += absent_count

        net_cash = (co_total + exp_total + adv_total) - ci_total
        cells = [
            s.get("date"),
            ci_total, co_total, net_cash,
            exp_total,
            adv_total,
            absent_count,
            vr_in_count, vr_out_count,
            dues_total,
            (s.get("notes") or "")[:200],
        ]
        for col_idx, val in enumerate(cells, start=1):
            ws.cell(row=row_idx, column=col_idx, value=val)
        row_idx += 1

    # Grand-total footer when we're rendering more than one day
    if len(sheets) > 1:
        grand_net = (grand_co + grand_exp + grand_adv) - grand_ci
        ws.cell(row=row_idx, column=1, value="TOTAL").font = _TOTAL_FONT
        for col_idx, val in enumerate(
            [grand_ci, grand_co, grand_net,
             grand_exp, grand_adv, grand_absent, "", "", grand_dues, ""],
            start=2,
        ):
            c = ws.cell(row=row_idx, column=col_idx, value=val)
            c.font = _TOTAL_FONT
    _autosize(ws, min_width=10, max_width=30)


# ─────────────────────────────────────────────────────────────────────────────
# Public API
# ─────────────────────────────────────────────────────────────────────────────
def build_daily_sheet_workbook(
    sheets: List[dict],
    staff_by_id: Dict[str, str] | None = None,
) -> bytes:
    """Assemble the 7-tab workbook and return raw xlsx bytes.

    Args:
        sheets: List of ``daily_sheets`` documents, oldest-first is nicest.
                Each dict must already carry the OCR extraction shape
                (``cash_in``, ``cash_out``, ``expenses``, ``expense_payouts``,
                ``vijay_ras_bhandar``, ``vijay_ras``, ``absent``, ``advances``,
                ``dues``, ``notes``, ``date``).
        staff_by_id: Optional {staff_id: name} lookup used to resolve names
                     for absent/advance rows that came in via matched IDs.
    """
    staff_by_id = staff_by_id or {}
    # Sort oldest → newest for a natural reading order in every tab.
    sheets = sorted([s for s in sheets if s], key=lambda x: str(x.get("date") or ""))

    wb = Workbook()
    # First blank sheet is auto-created by openpyxl; reuse it for Cash.
    _build_cash_sheet(wb.active, sheets)
    _build_expenses_sheet(wb.create_sheet(), sheets)
    _build_vijay_ras_sheet(wb.create_sheet(), sheets)
    _build_absent_sheet(wb.create_sheet(), sheets, staff_by_id)
    _build_advance_sheet(wb.create_sheet(), sheets, staff_by_id)
    _build_dues_sheet(wb.create_sheet(), sheets)
    _build_master_sheet(wb.create_sheet(), sheets, staff_by_id)

    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()
