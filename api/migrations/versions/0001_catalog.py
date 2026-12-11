"""Currencies and vendors: the schema the API had before migrations existed.

A database created earlier by `create_all` already has these tables. Mark it as migrated
with `uv run alembic stamp 0001`, then run `uv run alembic upgrade head`.

Revision ID: 0001
Revises:
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

Rate = sa.Numeric(precision=20, scale=8)


def upgrade() -> None:
    op.create_table(
        "currencies",
        sa.Column("code", sa.String(length=3), primary_key=True),
        sa.Column("name", sa.String(length=64), nullable=False),
        sa.Column("tokens_per_unit", Rate, nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
    )
    op.create_table(
        "vendors",
        sa.Column("id", sa.String(length=64), primary_key=True),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("unit", sa.String(length=64), nullable=False),
        sa.Column("tokens_per_unit", Rate, nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("vendors")
    op.drop_table("currencies")
