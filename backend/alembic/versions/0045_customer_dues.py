"""wise-plus: customer dues (khata): old balances, money received back, corrections.

Revision ID: 0045
Revises: 0044
Create Date: 2026-12-19
"""
from alembic import op

revision = "0045"
down_revision = "0044"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ('customer_dues',)


def upgrade() -> None:
    op.execute("""CREATE TABLE IF NOT EXISTS customer_dues (
	id UUID NOT NULL, 
	tenant_id UUID NOT NULL, 
	customer_id UUID NOT NULL, 
	outlet_id UUID, 
	kind VARCHAR(8) NOT NULL, 
	amount_paise BIGINT NOT NULL, 
	mode VARCHAR(5), 
	on_date DATE NOT NULL, 
	note VARCHAR(160), 
	shift_id UUID, 
	cash_movement_id UUID, 
	voided BOOLEAN DEFAULT 'false' NOT NULL, 
	void_reason VARCHAR(160), 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_due_kind CHECK (kind in ('opening','receipt','adjust')), 
	CONSTRAINT ck_due_amount CHECK (kind = 'adjust' or amount_paise > 0), 
	CONSTRAINT ck_due_mode CHECK (kind <> 'receipt' or mode in ('cash','upi','card','bank')), 
	FOREIGN KEY(tenant_id) REFERENCES tenants (id) ON DELETE CASCADE, 
	FOREIGN KEY(customer_id) REFERENCES customers (id), 
	FOREIGN KEY(outlet_id) REFERENCES outlets (id), 
	FOREIGN KEY(shift_id) REFERENCES shifts (id), 
	FOREIGN KEY(cash_movement_id) REFERENCES cash_movements (id), 
	FOREIGN KEY(created_by) REFERENCES users (id)
)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_customer_dues_customer_id ON customer_dues (customer_id)""")
    op.execute("""CREATE INDEX IF NOT EXISTS ix_customer_dues_tenant_id ON customer_dues (tenant_id)""")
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
