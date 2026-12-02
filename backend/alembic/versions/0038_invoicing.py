"""wise-plus: B2B invoicing (customers, invoices / quotes / notes, payments, settings, number series).

Revision ID: 0038
Revises: 0037
Create Date: 2026-12-02
"""
from alembic import op

revision = "0038"
down_revision = "0037"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ('inv_customers', 'inv_docs', 'inv_payments', 'inv_settings', 'inv_counters')


def upgrade() -> None:
    op.execute("""CREATE TABLE IF NOT EXISTS inv_customers (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	name VARCHAR(120) NOT NULL, 
	gstin VARCHAR(15), 
	pan VARCHAR(10), 
	email VARCHAR(120), 
	phone VARCHAR(15), 
	address TEXT, 
	city VARCHAR(60), 
	state_code VARCHAR(2), 
	pincode VARCHAR(6), 
	shipping_address TEXT, 
	payment_terms_days INTEGER NOT NULL, 
	credit_limit_paise INTEGER, 
	opening_paise INTEGER NOT NULL, 
	opening_on DATE, 
	tags JSONB, 
	notes TEXT, 
	active BOOLEAN NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_customers_tenant_id ON inv_customers (tenant_id)""")
    op.execute("""CREATE TABLE IF NOT EXISTS inv_docs (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	doc_type VARCHAR(12) NOT NULL, 
	outlet_id UUID NOT NULL, 
	customer_id UUID NOT NULL, 
	customer JSONB NOT NULL, 
	seller JSONB NOT NULL, 
	number VARCHAR(30), 
	fy VARCHAR(5), 
	doc_date DATE NOT NULL, 
	due_date DATE, 
	po_number VARCHAR(40), 
	po_date DATE, 
	place_of_supply VARCHAR(2), 
	supply_type VARCHAR(5) NOT NULL, 
	lines JSONB NOT NULL, 
	subtotal_paise INTEGER NOT NULL, 
	discount_bp INTEGER NOT NULL, 
	discount_paise INTEGER NOT NULL, 
	taxable_paise INTEGER NOT NULL, 
	shipping_paise INTEGER NOT NULL, 
	other_paise INTEGER NOT NULL, 
	cgst_paise INTEGER NOT NULL, 
	sgst_paise INTEGER NOT NULL, 
	igst_paise INTEGER NOT NULL, 
	round_off_paise INTEGER NOT NULL, 
	total_paise INTEGER NOT NULL, 
	tds_bp INTEGER NOT NULL, 
	tds_section VARCHAR(12), 
	tds_paise INTEGER NOT NULL, 
	tcs_bp INTEGER NOT NULL, 
	tcs_section VARCHAR(12), 
	tcs_paise INTEGER NOT NULL, 
	receivable_paise INTEGER NOT NULL, 
	paid_paise INTEGER NOT NULL, 
	status VARCHAR(10) NOT NULL, 
	notes TEXT, 
	terms TEXT, 
	against_id UUID, 
	converted_to_id UUID, 
	cancel_reason VARCHAR(200), 
	share_key VARCHAR(16), 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	issued_at TIMESTAMP WITH TIME ZONE, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE, 
	FOREIGN KEY(outlet_id) REFERENCES outlets (id), 
	FOREIGN KEY(customer_id) REFERENCES inv_customers (id), 
	UNIQUE (share_key), 
	FOREIGN KEY(created_by) REFERENCES users (id)
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_docs_tenant_id ON inv_docs (tenant_id)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_docs_customer ON inv_docs (tenant_id, customer_id)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_docs_date ON inv_docs (tenant_id, doc_date)""")
    op.execute("""CREATE TABLE IF NOT EXISTS inv_payments (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	customer_id UUID NOT NULL, 
	doc_id UUID, 
	amount_paise INTEGER NOT NULL, 
	paid_on DATE NOT NULL, 
	mode VARCHAR(10) NOT NULL, 
	reference VARCHAR(60), 
	notes VARCHAR(200), 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE, 
	FOREIGN KEY(customer_id) REFERENCES inv_customers (id), 
	FOREIGN KEY(doc_id) REFERENCES inv_docs (id), 
	FOREIGN KEY(created_by) REFERENCES users (id)
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_pay_customer ON inv_payments (tenant_id, customer_id)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_payments_tenant_id ON inv_payments (tenant_id)""")
    op.execute("""CREATE TABLE IF NOT EXISTS inv_settings (
	tenant_id UUID NOT NULL, 
	prefixes JSONB, 
	terms TEXT, 
	notes TEXT, 
	payment_terms_days INTEGER NOT NULL, 
	bank JSONB, 
	brand_color VARCHAR(9), 
	PRIMARY KEY (tenant_id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
    op.execute("""CREATE TABLE IF NOT EXISTS inv_counters (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	series VARCHAR(24) NOT NULL, 
	fy VARCHAR(5) NOT NULL, 
	last INTEGER NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_inv_counters_tenant_id ON inv_counters (tenant_id)""")
    op.execute("""CREATE UNIQUE INDEX IF NOT EXISTS uq_inv_counter ON inv_counters (tenant_id, series, fy)""")
    for t in TABLES:
        op.execute(f"alter table {t} enable row level security")
        op.execute(f"alter table {t} force row level security")
        op.execute(f"drop policy if exists tenant_isolation on {t}")
        op.execute(f"create policy tenant_isolation on {t} using (tenant_id = {CURRENT_TENANT} or {BYPASS}) "
                   f"with check (tenant_id = {CURRENT_TENANT} or {BYPASS})")
        op.execute("do $$ begin if exists (select 1 from pg_roles where rolname = 'wise_app') then "
                   f"grant select, insert, update, delete on {t} to wise_app; end if; end $$;")


def downgrade() -> None:
    for t in reversed(TABLES):
        op.execute(f"drop table if exists {t}")
