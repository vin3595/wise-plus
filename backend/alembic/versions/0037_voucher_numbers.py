"""wise-plus: voucher numbers for the CA voucher register.

Revision ID: 0037
Revises: 0036
Create Date: 2026-12-02
"""
from alembic import op

revision = "0037"
down_revision = "0036"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"


def upgrade() -> None:
    op.execute("""create table if not exists voucher_numbers (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        source_key varchar(40) not null, number varchar(20) not null, note varchar(300),
        created_at timestamptz not null default now())""")
    op.execute("create unique index if not exists uq_voucher_source on voucher_numbers (tenant_id, source_key)")
    op.execute("create unique index if not exists uq_voucher_number on voucher_numbers (tenant_id, number)")
    t = "voucher_numbers"
    op.execute(f"alter table {t} enable row level security")
    op.execute(f"alter table {t} force row level security")
    op.execute(f"drop policy if exists tenant_isolation on {t}")
    op.execute(f"create policy tenant_isolation on {t} using (tenant_id = {CURRENT_TENANT} or {BYPASS}) "
               f"with check (tenant_id = {CURRENT_TENANT} or {BYPASS})")
    op.execute("do $$ begin if exists (select 1 from pg_roles where rolname = 'wise_app') then "
               f"grant select, insert, update, delete on {t} to wise_app; end if; end $$;")


def downgrade() -> None:
    op.execute("drop table if exists voucher_numbers")
