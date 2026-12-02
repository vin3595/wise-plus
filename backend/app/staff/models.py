"""wise-plus: staff and payroll (ported from Ease My Bill's Staff page).

Salary rule, as the owner set it in EMB: the per-day rate is the monthly salary ÷ contract days (usually 30) and stays
the same every month, so a 31-day month pays one day more and February a little less. Leaves up to the paid allowance
are paid; more are cut. No leave at all earns the full-attendance bonus. Amounts are in paise."""
import uuid
from datetime import date, datetime

from sqlalchemy import Boolean, Date, DateTime, Float, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from ..models import Base, pk, tenant_fk


class StaffMember(Base):
    __tablename__ = "staff_members"
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    outlet_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("outlets.id"))   # None: all outlets
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    alias: Mapped[str | None] = mapped_column(String(80))            # how the daily sheet writes the name
    phone: Mapped[str | None] = mapped_column(String(15))
    monthly_salary_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    working_days: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    paid_leaves: Mapped[int] = mapped_column(Integer, default=0, nullable=False)          # per month
    bonus_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)          # full-attendance bonus
    upi_id: Mapped[str | None] = mapped_column(String(80))
    joined_on: Mapped[date | None] = mapped_column(Date)
    opening_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)        # + we owe them, − they owe us
    opening_on: Mapped[date | None] = mapped_column(Date)
    notes: Mapped[str | None] = mapped_column(String(300))
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class StaffMonth(Base):
    """Attendance for one person and month. Daily sheets fill present_dates; days_worked can also be typed."""
    __tablename__ = "staff_months"
    __table_args__ = (UniqueConstraint("staff_id", "month", name="uq_staff_month"),)
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    staff_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("staff_members.id", ondelete="CASCADE"), index=True, nullable=False)
    month: Mapped[str] = mapped_column(String(7), nullable=False)                         # YYYY-MM
    present_dates: Mapped[list] = mapped_column(JSONB, default=list, nullable=False)
    leave_dates: Mapped[list] = mapped_column(JSONB, default=list, nullable=False)
    days_worked: Mapped[float] = mapped_column(Float, default=0, nullable=False)
    typed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)           # days typed by hand, not from sheets
    notes: Mapped[str | None] = mapped_column(String(300))


class StaffTxn(Base):
    """Money paid to staff: an advance or a salary payment."""
    __tablename__ = "staff_txns"
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    staff_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("staff_members.id", ondelete="CASCADE"), index=True, nullable=False)
    month: Mapped[str] = mapped_column(String(7), nullable=False)
    kind: Mapped[str] = mapped_column(String(12), nullable=False)                         # advance | salary
    amount_paise: Mapped[int] = mapped_column(Integer, nullable=False)
    method: Mapped[str] = mapped_column(String(10), default="cash", nullable=False)       # cash | upi | bank | cheque
    paid_on: Mapped[date] = mapped_column(Date, nullable=False)
    reference: Mapped[str | None] = mapped_column(String(60))
    note: Mapped[str | None] = mapped_column(String(200))
    sheet_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), index=True)   # came from this daily sheet
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
