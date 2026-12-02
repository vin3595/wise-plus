"""wise-plus: recurring expenses (rent, internet… due each month or week).

Revision ID: 0040
Revises: 0039
Create Date: 2026-12-02
"""
from alembic import op

revision = "0040"
down_revision = "0039"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ('recurring_expenses',)


def upgrade() -> None:
    op.execute("""CREATE TABLE IF NOT EXISTS recurring_expenses (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	outlet_id UUID NOT NULL, 
	label VARCHAR(60) NOT NULL, 
	category VARCHAR(40) NOT NULL, 
	amount_paise INTEGER NOT NULL, 
	cadence VARCHAR(7) NOT NULL, 
	day INTEGER NOT NULL, 
	paid_from VARCHAR(7) NOT NULL, 
	fixed BOOLEAN NOT NULL, 
	last_period VARCHAR(8), 
	last_expense_id UUID, 
	active BOOLEAN NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE, 
	FOREIGN KEY(outlet_id) REFERENCES outlets (id)
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_recurring_expenses_tenant_id ON recurring_expenses (tenant_id)""")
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
