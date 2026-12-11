"""Migrate the database to the latest schema, then load currencies and vendors from
config/rates.yaml.

Safe to run again: migrations already applied are skipped and existing rows are updated in place.
"""

from decimal import Decimal
from pathlib import Path

import yaml
from alembic import command
from alembic.config import Config
from sqlalchemy.orm import Session

from token_ninja_api.db import get_engine
from token_ninja_api.models import Currency, Vendor
from token_ninja_api.settings import API_ROOT, get_settings


def load_seed(session: Session, seed_file: Path) -> None:
    data = yaml.safe_load(seed_file.read_text())
    for row in data.get("currencies", []):
        session.merge(
            Currency(
                code=row["code"].upper(),
                name=row["name"],
                tokens_per_unit=Decimal(str(row["tokens_per_unit"])),
                active=row.get("active", True),
            )
        )
    for row in data.get("vendors", []):
        session.merge(
            Vendor(
                id=row["id"],
                name=row["name"],
                unit=row["unit"],
                tokens_per_unit=Decimal(str(row["tokens_per_unit"])),
                active=row.get("active", True),
            )
        )
    session.commit()


def migrate() -> None:
    command.upgrade(Config(API_ROOT / "alembic.ini"), "head")


def main() -> None:
    migrate()
    engine = get_engine()
    with Session(engine) as session:
        load_seed(session, get_settings().seed_file)
    print("Seeded currencies and vendors.")


if __name__ == "__main__":
    main()
