"""wise-plus: PINs move to 6 digits. Remember each PIN's length, so the Users page can flag the old 4-digit ones
(they still sign in until changed).

Revision ID: 0044
Revises: 0043
Create Date: 2026-12-18
"""
from alembic import op

revision = "0044"
down_revision = "0043"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("alter table users add column if not exists pin_len smallint")


def downgrade() -> None:
    op.execute("alter table users drop column if exists pin_len")
