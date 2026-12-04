"""tingping on FastAPI with a SQLite device table.

    pip install -r requirements.txt
    uvicorn app:app --port 8000

Then open the React example (examples/react-app) and send events with the Python
agent (examples/python-agent).
"""

from __future__ import annotations

import logging

from server import build_app
from settings import load_settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
app = build_app(load_settings())
