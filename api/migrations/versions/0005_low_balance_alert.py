"""An account's low-balance alert.

Revision ID: 0005
Revises: 0004
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0005"
down_revision: str | None = "0004"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("accounts") as batch:
        batch.add_column(sa.Column("low_balance_cents", sa.BigInteger()))


def downgrade() -> None:
    with op.batch_alter_table("accounts") as batch:
        batch.drop_column("low_balance_cents")
