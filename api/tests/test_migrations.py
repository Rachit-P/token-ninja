from pathlib import Path

from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from sqlalchemy import create_engine, inspect

from token_ninja_api.db import Base
from token_ninja_api.settings import API_ROOT


def alembic_config(connection: object) -> Config:
    config = Config(API_ROOT / "alembic.ini")
    config.attributes["connection"] = connection
    config.attributes["configure_logger"] = False
    return config


def test_migrations_match_models_and_downgrade_cleanly(tmp_path: Path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'm.db'}")
    with engine.begin() as connection:
        command.upgrade(alembic_config(connection), "head")
        # If this fails, a model changed without a migration:
        #   uv run alembic revision --autogenerate -m "describe the change"
        diff = compare_metadata(MigrationContext.configure(connection), Base.metadata)
        assert diff == []

    with engine.begin() as connection:
        command.downgrade(alembic_config(connection), "base")
        assert inspect(connection).get_table_names() == ["alembic_version"]
    engine.dispose()
