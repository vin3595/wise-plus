"""wise-plus: staff & payroll — people, monthly attendance, advances and salary payments.

Revision ID: 0035
Revises: 0034
Create Date: 2026-12-02
"""
from alembic import op

revision = "0035"
down_revision = "0034"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"
TABLES = ("staff_members", "staff_months", "staff_txns")


def upgrade() -> None:
    op.execute("""create table if not exists staff_members (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        outlet_id uuid references outlets(id), name varchar(80) not null, alias varchar(80), phone varchar(15),
        monthly_salary_paise integer not null default 0, working_days integer not null default 30,
        paid_leaves integer not null default 0, bonus_paise integer not null default 0, upi_id varchar(80),
        joined_on date, opening_paise integer not null default 0, opening_on date, notes varchar(300),
        active boolean not null default true, created_at timestamptz not null default now())""")
    op.execute("create index if not exists ix_staff_members_tenant_id on staff_members (tenant_id)")
    op.execute("""create table if not exists staff_months (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        staff_id uuid not null references staff_members(id) on delete cascade, month varchar(7) not null,
        present_dates jsonb not null default '[]', leave_dates jsonb not null default '[]',
        days_worked double precision not null default 0, typed boolean not null default false, notes varchar(300),
        constraint uq_staff_month unique (staff_id, month))""")
    op.execute("create index if not exists ix_staff_months_tenant_id on staff_months (tenant_id)")
    op.execute("create index if not exists ix_staff_months_staff_id on staff_months (staff_id)")
    op.execute("""create table if not exists staff_txns (
        id uuid primary key, tenant_id uuid not null references tenants(id) on delete cascade,
        staff_id uuid not null references staff_members(id) on delete cascade, month varchar(7) not null,
        kind varchar(12) not null, amount_paise integer not null, method varchar(10) not null default 'cash',
        paid_on date not null, reference varchar(60), note varchar(200), sheet_id uuid,
        created_by uuid references users(id), created_at timestamptz not null default now())""")
    op.execute("create index if not exists ix_staff_txns_tenant_id on staff_txns (tenant_id)")
    op.execute("create index if not exists ix_staff_txns_staff_id on staff_txns (staff_id)")
    op.execute("create index if not exists ix_staff_txns_sheet_id on staff_txns (sheet_id)")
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
