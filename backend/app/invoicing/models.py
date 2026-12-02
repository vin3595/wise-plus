"""wise-plus: B2B invoicing (from Ease My Bill's invoicing): business customers, GST invoices, quotes,
credit and debit notes, and customers' payments. Money in paise, GST rates in basis points (5% = 500).

A document is a draft until it is issued; issuing gives it the next number in its series for the financial year
(INV/26-27/0001, QT/…, CN/…, DN/…). Issued documents are never deleted, only cancelled (the number stays used).
What each invoice still owes is worked out from payments and credit notes every time (see service.settle), so it
can never drift."""
from __future__ import annotations

import uuid
from datetime import date, datetime

from sqlalchemy import Boolean, Date, DateTime, ForeignKey, Index, Integer, String, Text, func
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from ..models import Base, pk, tenant_fk


class InvCustomer(Base):
    __tablename__ = "inv_customers"
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    gstin: Mapped[str | None] = mapped_column(String(15))
    pan: Mapped[str | None] = mapped_column(String(10))
    email: Mapped[str | None] = mapped_column(String(120))
    phone: Mapped[str | None] = mapped_column(String(15))
    address: Mapped[str | None] = mapped_column(Text)
    city: Mapped[str | None] = mapped_column(String(60))
    state_code: Mapped[str | None] = mapped_column(String(2))       # GST state code, e.g. 08 Rajasthan
    pincode: Mapped[str | None] = mapped_column(String(6))
    shipping_address: Mapped[str | None] = mapped_column(Text)
    payment_terms_days: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    credit_limit_paise: Mapped[int | None] = mapped_column(Integer)
    opening_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)   # + they owed us, - we owed them
    opening_on: Mapped[date | None] = mapped_column(Date)
    tags: Mapped[list | None] = mapped_column(JSONB)
    notes: Mapped[str | None] = mapped_column(Text)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class InvDoc(Base):
    """An invoice, quote, credit note or debit note."""
    __tablename__ = "inv_docs"
    __table_args__ = (Index("ix_inv_docs_customer", "tenant_id", "customer_id"), Index("ix_inv_docs_date", "tenant_id", "doc_date"))
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    doc_type: Mapped[str] = mapped_column(String(12), nullable=False)             # invoice | quote | credit_note | debit_note
    outlet_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("outlets.id"), nullable=False)   # the seller (GSTIN)
    customer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("inv_customers.id"), nullable=False)
    customer: Mapped[dict] = mapped_column(JSONB, nullable=False)                 # name, GSTIN, address as printed
    seller: Mapped[dict] = mapped_column(JSONB, nullable=False)                   # outlet name, GSTIN, address as printed
    number: Mapped[str | None] = mapped_column(String(30))
    fy: Mapped[str | None] = mapped_column(String(5))
    doc_date: Mapped[date] = mapped_column(Date, nullable=False)
    due_date: Mapped[date | None] = mapped_column(Date)
    po_number: Mapped[str | None] = mapped_column(String(40))
    po_date: Mapped[date | None] = mapped_column(Date)
    place_of_supply: Mapped[str | None] = mapped_column(String(2))
    supply_type: Mapped[str] = mapped_column(String(5), default="intra", nullable=False)   # intra | inter
    lines: Mapped[list] = mapped_column(JSONB, nullable=False)
    subtotal_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)        # taxable before the overall discount
    discount_bp: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    discount_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    taxable_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    shipping_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    other_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    cgst_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sgst_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    igst_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    round_off_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    total_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tds_bp: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tds_section: Mapped[str | None] = mapped_column(String(12))
    tds_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tcs_bp: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tcs_section: Mapped[str | None] = mapped_column(String(12))
    tcs_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    receivable_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)      # total - TDS + TCS
    paid_paise: Mapped[int] = mapped_column(Integer, default=0, nullable=False)            # payments + credit notes set against it
    status: Mapped[str] = mapped_column(String(10), default="draft", nullable=False)       # draft | issued | partial | paid | cancelled | converted
    notes: Mapped[str | None] = mapped_column(Text)
    terms: Mapped[str | None] = mapped_column(Text)
    against_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))              # credit/debit note: the invoice; invoice: the quote
    converted_to_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))         # quote → invoice
    cancel_reason: Mapped[str | None] = mapped_column(String(200))
    share_key: Mapped[str | None] = mapped_column(String(16), unique=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    issued_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)


class InvPayment(Base):
    """Money received from a business customer, for one invoice or (when none is picked) the oldest open ones."""
    __tablename__ = "inv_payments"
    __table_args__ = (Index("ix_inv_pay_customer", "tenant_id", "customer_id"),)
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    customer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("inv_customers.id"), nullable=False)
    doc_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("inv_docs.id"))
    amount_paise: Mapped[int] = mapped_column(Integer, nullable=False)
    paid_on: Mapped[date] = mapped_column(Date, nullable=False)
    mode: Mapped[str] = mapped_column(String(10), default="upi", nullable=False)   # cash | upi | bank | cheque | card | other
    reference: Mapped[str | None] = mapped_column(String(60))
    notes: Mapped[str | None] = mapped_column(String(200))
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class InvSettings(Base):
    __tablename__ = "inv_settings"
    tenant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True)
    prefixes: Mapped[dict | None] = mapped_column(JSONB)          # {"invoice": "INV", "quote": "QT", ...}
    terms: Mapped[str | None] = mapped_column(Text)
    notes: Mapped[str | None] = mapped_column(Text)
    payment_terms_days: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    bank: Mapped[dict | None] = mapped_column(JSONB)              # bank_name, account_name, account_number, ifsc
    brand_color: Mapped[str | None] = mapped_column(String(9))


class InvCounter(Base):
    __tablename__ = "inv_counters"
    __table_args__ = (Index("uq_inv_counter", "tenant_id", "series", "fy", unique=True),)
    id: Mapped[uuid.UUID] = pk()
    tenant_id: Mapped[uuid.UUID] = tenant_fk()
    series: Mapped[str] = mapped_column(String(24), nullable=False)    # e.g. "INV" or "INV-SW" when outlets have their own GSTINs
    fy: Mapped[str] = mapped_column(String(5), nullable=False)
    last: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
