"""When a paused plan was paused.

Revision ID: 0004
Revises: 0003
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004"
down_revision: str | None = "0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Plans paused before this column existed keep a null paused_at; clients show them as paused.
    with op.batch_alter_table("plans") as batch:
        batch.add_column(sa.Column("paused_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    with op.batch_alter_table("plans") as batch:
        batch.drop_column("paused_at")
