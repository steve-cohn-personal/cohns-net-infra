"""newsletter subscribers and sends

Adds `subscribers` (double opt-in recipe newsletter: pending -> confirmed ->
unsubscribed, with a per-row secret token for the confirm/unsubscribe links) and
`newsletter_sends` (one row per recipe announcement mailed).

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-09
"""
import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "subscribers",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("email", sa.String(255), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="pending"),
        sa.Column("token", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("confirm_sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("confirmed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("unsubscribed_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_subscribers_email", "subscribers", ["email"], unique=True)
    op.create_index("ix_subscribers_status", "subscribers", ["status"])
    op.create_index("ix_subscribers_token", "subscribers", ["token"], unique=True)

    op.create_table(
        "newsletter_sends",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("recipe_slug", sa.String(200), nullable=False),
        sa.Column("subject", sa.String(300), nullable=False),
        sa.Column("sent_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("failed_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_newsletter_sends_recipe_slug", "newsletter_sends", ["recipe_slug"])


def downgrade() -> None:
    op.drop_index("ix_newsletter_sends_recipe_slug", table_name="newsletter_sends")
    op.drop_table("newsletter_sends")
    op.drop_index("ix_subscribers_token", table_name="subscribers")
    op.drop_index("ix_subscribers_status", table_name="subscribers")
    op.drop_index("ix_subscribers_email", table_name="subscribers")
    op.drop_table("subscribers")
