"""wise-plus: purchase price alerts (limits and dismissed alerts).

Revision ID: 0039
Revises: 0038
Create Date: 2026-12-02
"""
from alembic import op

revision = "0039"
down_revision = "0038"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ('price_watch', 'price_alert_dismissed')


def upgrade() -> None:
    op.execute("""CREATE TABLE IF NOT EXISTS price_watch (
	tenant_id UUID NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	inc_bp INTEGER NOT NULL, 
	dec_bp INTEGER NOT NULL, 
	PRIMARY KEY (tenant_id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
    op.execute("""CREATE TABLE IF NOT EXISTS price_alert_dismissed (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	purchase_id UUID NOT NULL, 
	stock_item_id UUID NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
)""")
    op.execute("""CREATE UNIQUE INDEX IF NOT EXISTS uq_price_dismissed ON price_alert_dismissed (tenant_id, purchase_id, stock_item_id)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_price_alert_dismissed_tenant_id ON price_alert_dismissed (tenant_id)""")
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
