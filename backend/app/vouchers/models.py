"""wise-plus: voucher numbers for the CA's voucher register (from Ease My Bill's vouchers).

The vouchers themselves are not stored: they are built from the money records (cash drawer, petty and daily-sheet
expenses, staff advances and salary, supplier payments, bank lines), exactly as the Tally export builds them, so
nothing is entered twice. This table only remembers the number each voucher was given the first time it was listed
(PV-2611-0001…), so numbers never change once the CA has them, plus a note on any voucher."""
from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, Index, String, func
from sqlalchemy.orm import Mapped, mapped_column

from ..models import Base, pk, tenant_fk


class VoucherNo(Base):
    __tablename__ = "voucher_numbers"
    __table_args__ = (Index("uq_voucher_source", "tenant_id", "source_key", unique=True),
                      Index("uq_voucher_number", "tenant_id", "number", unique=True))
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    source_key: Mapped[str] = mapped_column(String(40), nullable=False)     # the record's own voucher number (PETTY-1a2b3c4d…)
    number: Mapped[str] = mapped_column(String(20), nullable=False)
    note: Mapped[str | None] = mapped_column(String(300))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
