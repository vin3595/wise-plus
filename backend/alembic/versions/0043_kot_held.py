"""wise-plus: a kitchen slip can be held while the bill screen is open ("Other…" payment), so closing that
screen without saving never sends anything to the kitchen.

Revision ID: 0043
Revises: 0042
Create Date: 2026-12-18
"""
from alembic import op

revision = "0043"
down_revision = "0042"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("alter table kots drop constraint if exists ck_kot_status")
    op.execute("alter table kots add constraint ck_kot_status check "
               "(status in ('held','new','preparing','ready','served','cancelled'))")


def downgrade() -> None:
    op.execute("set local app.bypass_rls = 'on'")   # kots has forced row security
    op.execute("update kots set status = 'new' where status = 'held'")
    op.execute("alter table kots drop constraint if exists ck_kot_status")
    op.execute("alter table kots add constraint ck_kot_status check "
               "(status in ('new','preparing','ready','served','cancelled'))")
