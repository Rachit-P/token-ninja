"""Recurring plans (SIP and SWP), their runs, and a link from ledger entries to the plan.

Revision ID: 0003
Revises: 0002
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

Rate = sa.Numeric(precision=20, scale=8)


def upgrade() -> None:
    op.create_table(
        "plans",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("account_id", sa.String(length=36), sa.ForeignKey("accounts.id"), nullable=False),
        sa.Column("kind", sa.String(length=8), nullable=False),
        sa.Column("cadence", sa.String(length=16), nullable=False),
        sa.Column("currency", sa.String(length=3), sa.ForeignKey("currencies.code")),
        sa.Column("amount", Rate),
        sa.Column("vendor_id", sa.String(length=64), sa.ForeignKey("vendors.id")),
        sa.Column("tokens", Rate),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("anchor_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("next_run_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_plans_account_id", "plans", ["account_id"])
    op.create_index("ix_plans_due", "plans", ["status", "next_run_at"])

    with op.batch_alter_table("ledger_entries") as batch:
        batch.add_column(sa.Column("plan_id", sa.String(length=36)))
        batch.create_foreign_key("fk_ledger_entries_plan_id", "plans", ["plan_id"], ["id"])

    op.create_table(
        "plan_runs",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("plan_id", sa.String(length=36), sa.ForeignKey("plans.id"), nullable=False),
        sa.Column("scheduled_for", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("reason", sa.String(length=128)),
        sa.Column("ledger_entry_id", sa.Integer(), sa.ForeignKey("ledger_entries.id")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("plan_id", "scheduled_for", name="uq_plan_run_time"),
    )
    op.create_index("ix_plan_runs_plan_id", "plan_runs", ["plan_id"])


def downgrade() -> None:
    op.drop_index("ix_plan_runs_plan_id", table_name="plan_runs")
    op.drop_table("plan_runs")
    with op.batch_alter_table("ledger_entries") as batch:
        batch.drop_constraint("fk_ledger_entries_plan_id", type_="foreignkey")
        batch.drop_column("plan_id")
    op.drop_index("ix_plans_due", table_name="plans")
    op.drop_index("ix_plans_account_id", table_name="plans")
    op.drop_table("plans")
