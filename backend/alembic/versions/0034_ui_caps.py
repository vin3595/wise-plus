"""wise-plus: show the whole app in CAPITAL LETTERS (owner's choice under Branding).

Revision ID: 0034
Revises: 0033
Create Date: 2026-12-02
"""
from alembic import op

revision = "0034"
down_revision = "0033"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("alter table tenants add column if not exists ui_caps boolean not null default false")


def downgrade() -> None:
    op.execute("alter table tenants drop column if exists ui_caps")
