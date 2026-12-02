"""wise-plus: production lots and the weekly summary email setting.

Revision ID: 0041
Revises: 0040
Create Date: 2026-12-02
"""
from alembic import op

revision = "0041"
down_revision = "0040"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ('prep_lots', 'weekly_reports')


def upgrade() -> None:
    op.execute("""CREATE TABLE IF NOT EXISTS prep_lots (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	outlet_id UUID NOT NULL, 
	stock_item_id UUID NOT NULL, 
	lot_no VARCHAR(20) NOT NULL, 
	barcode VARCHAR(13) NOT NULL, 
	made_on DATE NOT NULL, 
	expires_on DATE, 
	made_m BIGINT NOT NULL, 
	left_m BIGINT NOT NULL, 
	cost_paise INTEGER NOT NULL, 
	prep_ref UUID, 
	note VARCHAR(200), 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE, 
	FOREIGN KEY(outlet_id) REFERENCES outlets (id), 
	FOREIGN KEY(stock_item_id) REFERENCES stock_items (id), 
	FOREIGN KEY(created_by) REFERENCES users (id)
)""")
    op.execute("""CREATE UNIQUE INDEX IF NOT EXISTS uq_prep_lot_code ON prep_lots (tenant_id, barcode)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_prep_lots_tenant_id ON prep_lots (tenant_id)""")
    op.execute("""CREATE UNIQUE INDEX IF NOT EXISTS uq_prep_lot_no ON prep_lots (tenant_id, lot_no)""")
    op.execute("""CREATE TABLE IF NOT EXISTS weekly_reports (
	tenant_id UUID NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	email VARCHAR(200), 
	PRIMARY KEY (tenant_id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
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
