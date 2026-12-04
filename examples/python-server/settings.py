"""Local state for the example: a data/ directory with the device database and secrets.

On first start it generates a VAPID key pair and a producer secret and saves them in
data/secrets.json, the same file format the Node example writes. The Python agent
example reads the producer key and secret from it.
"""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass
from pathlib import Path

from tingping_core.drivers.webpush import generate_vapid_keys

DEFAULT_DATA_DIR = Path(__file__).resolve().parent / "data"


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    producer_api_key: str
    producer_secret: str
    vapid_subject: str
    vapid_public_key: str
    vapid_private_key: str
    cors_origins: list[str]

    @property
    def database_path(self) -> str:
        return str(self.data_dir / "devices.db")


def load_settings(data_dir: Path | None = None) -> Settings:
    data_dir = data_dir or Path(os.environ.get("TINGPING_DATA_DIR", DEFAULT_DATA_DIR))
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "secrets.json"
    if path.exists():
        stored = json.loads(path.read_text(encoding="utf-8"))
    else:
        keys = generate_vapid_keys()
        stored = {
            "producer_api_key": "tp_example",
            "producer_secret": secrets.token_urlsafe(32),
            "vapid_subject": "mailto:admin@localhost",
            "vapid_public_key": keys["public_key"],
            "vapid_private_key": keys["private_key"],
        }
        path.write_text(json.dumps(stored, indent=2) + "\n", encoding="utf-8")
    origins = os.environ.get("TINGPING_CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173")
    return Settings(
        data_dir=data_dir,
        producer_api_key=stored["producer_api_key"],
        producer_secret=stored["producer_secret"],
        vapid_subject=stored["vapid_subject"],
        vapid_public_key=stored["vapid_public_key"],
        vapid_private_key=stored["vapid_private_key"],
        cors_origins=[o.strip() for o in origins.split(",") if o.strip()],
    )
