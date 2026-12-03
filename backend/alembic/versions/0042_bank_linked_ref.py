"""wise-plus: bank lines linked to the record they already are (petty expense, customer payment).

Revision ID: 0042
Revises: 0041
Create Date: 2026-12-02
"""
from alembic import op

revision = "0042"
down_revision = "0041"
branch_labels = None
depends_on = None

CURRENT_TENANT = "nullif(current_setting('app.tenant_id', true), '')::uuid"
BYPASS = "coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'"


def upgrade() -> None:
    op.execute("alter table bank_txns add column if not exists linked_ref varchar(60)")
    op.execute("create index if not exists ix_bank_txns_linked_ref on bank_txns (linked_ref)")


def downgrade() -> None:
    op.execute("drop index if exists ix_bank_txns_linked_ref")
    op.execute("alter table bank_txns drop column if exists linked_ref")
