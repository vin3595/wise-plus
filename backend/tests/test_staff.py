"""Staff & payroll: the salary rule (Ease My Bill's examples), attendance, advances, balance, bonus."""
import os

import pytest

from app.staff.pay import breakdown


def test_salary_rule_matches_emb_examples():
    # ₹12,000 a month, 30-day contract: ₹400 a day whatever the month
    assert breakdown(1_200_000, "2026-07", 31, 0, 0)["salary_paise"] == 1_240_000       # 31 days worked
    assert breakdown(1_200_000, "2026-04", 30, 0, 0)["salary_paise"] == 1_200_000
    assert breakdown(1_200_000, "2026-02", 28, 0, 0)["salary_paise"] == 1_120_000
    b = breakdown(1_200_000, "2026-07", 31, 2, 100_000)                                  # no leave: bonus
    assert b["bonus_paise"] == 100_000 and b["salary_paise"] == 1_340_000
    b = breakdown(1_200_000, "2026-07", 28, 2, 100_000)                                  # 3 leaves, 2 paid
    assert b["leaves"] == 3 and b["paid_leaves_used"] == 2 and b["unpaid_leaves"] == 1
    assert b["bonus_paise"] == 0 and b["salary_paise"] == 40_000 * 30
    assert breakdown(1_200_000, "2026-07", 0, 2, 100_000)["salary_paise"] == 80_000      # nothing worked: only paid leaves
    assert breakdown(1_200_000, "2026-07", 40, 0, 0)["days_worked"] == 31                # can't work more days than the month


def test_days_still_to_come_and_before_joining_are_not_leave():
    from datetime import date
    # 2 Dec: two days so far, both worked → no leave, no unpaid days, bonus waits for month end
    b = breakdown(1_200_000, "2026-12", 2, 2, 100_000, today=date(2026, 12, 2))
    assert b["days_counted"] == 2 and b["leaves"] == 0 and b["salary_paise"] == 80_000 and b["bonus_paise"] == 0
    # joined 21 Nov, worked all 10 days → full-attendance bonus at month end
    b = breakdown(1_200_000, "2026-11", 10, 2, 100_000, joined_on=date(2026, 11, 21), today=date(2026, 12, 2))
    assert b["days_counted"] == 10 and b["leaves"] == 0 and b["bonus_paise"] == 100_000
    # a month that hasn't started: nothing counts
    assert breakdown(1_200_000, "2027-01", 0, 2, 0, today=date(2026, 12, 2))["salary_paise"] == 0
