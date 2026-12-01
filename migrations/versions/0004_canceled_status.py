from typing import Sequence, Union

from alembic import op

revision: str = "0004_canceled_status"
down_revision: Union[str, None] = "0003_progress"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("ALTER TYPE job_status ADD VALUE IF NOT EXISTS 'CANCELED'")


def downgrade() -> None:
    op.execute("UPDATE jobs SET status = 'FAILED' WHERE status = 'CANCELED'")
    op.execute("ALTER TYPE job_status RENAME TO job_status_old")
    op.execute("CREATE TYPE job_status AS ENUM ('PENDING', 'PROCESSING', 'DONE', 'FAILED')")
    op.execute(
        "ALTER TABLE jobs ALTER COLUMN status TYPE job_status USING status::text::job_status"
    )
    op.execute("DROP TYPE job_status_old")
