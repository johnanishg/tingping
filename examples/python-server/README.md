# Example: tingping-core on FastAPI

- `app.py`: the uvicorn entry point.
- `server.py`: builds the app.
  - The engine uses a SQLite device table, and Web Push with VAPID keys generated on first start.
  - `demo_authenticate` trusts `Bearer demo:<user>`. **Replace it with your real auth.**
  - CORS is enabled for the React example on port 5173.
- `sqlite_adapter.py`: the five-method storage adapter over the standard library's `sqlite3`. Port the SQL to your own database.
- `settings.py`: creates `data/secrets.json` (VAPID keys and the producer secret) and `data/devices.db` on first start.

```bash
pip install -r requirements.txt     # inside this repository: pip install -e "../../pypi/core[webpush]" uvicorn
uvicorn app:app --port 8000
```

Environment variables:

- `TINGPING_DATA_DIR` moves `data/`.
- `TINGPING_CORS_ORIGINS` (comma-separated) changes the allowed browser origins.

Tests: `pytest` runs the adapter through `tingping_core.testing.adapter_conformance_cases`, and checks registration and a signed dispatch.
