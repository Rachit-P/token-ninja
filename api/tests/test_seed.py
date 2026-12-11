from pathlib import Path

from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session

from token_ninja_api.db import Base
from token_ninja_api.models import Currency, Vendor
from token_ninja_api.seed import load_seed


def test_seed_is_safe_to_rerun_and_updates_rates(tmp_path: Path) -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    seed = tmp_path / "rates.yaml"
    seed.write_text(
        "currencies:\n  - {code: usd, name: US Dollar, tokens_per_unit: '100'}\n"
        "vendors:\n  - {id: gpu, name: GPU, unit: GPU-hour, tokens_per_unit: '250'}\n"
    )
    with Session(engine) as session:
        load_seed(session, seed)
        load_seed(session, seed)
        assert session.scalar(select(func.count()).select_from(Currency)) == 1
        assert session.scalar(select(func.count()).select_from(Vendor)) == 1

    seed.write_text(
        "currencies:\n  - {code: USD, name: US Dollar, tokens_per_unit: '120', active: false}\n"
    )
    with Session(engine) as session:
        load_seed(session, seed)
        usd = session.get(Currency, "USD")
        assert usd is not None
        assert str(usd.tokens_per_unit) == "120.00000000"
        assert usd.active is False
    engine.dispose()
