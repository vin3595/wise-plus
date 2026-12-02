"""wise-plus: Vijay Ras rates and monthly settlements (the in/out comes from saved daily sheets).

Revision ID: 0036
Revises: 0035
Create Date: 2026-12-02
"""
from alembic import op

revision = "0036"
down_revision = "0035"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ("vr_prices", "vr_settlements")


def upgrade() -> None:
    op.execute("""create table if not exists vr_prices (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        side varchar(3) not null, item varchar(40) not null, price_paise integer not null,
        updated_at timestamptz not null default now())""")
    op.execute("create unique index if not exists uq_vr_price on vr_prices (tenant_id, side, item)")
    op.execute("""create table if not exists vr_settlements (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        month varchar(7) not null, in_paise integer not null, out_paise integer not null, detail jsonb not null,
        note varchar(200), settled_by uuid references users(id), settled_at timestamptz not null default now())""")
    op.execute("create unique index if not exists uq_vr_settlement on vr_settlements (tenant_id, month)")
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
