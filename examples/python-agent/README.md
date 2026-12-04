# Example: a sync agent with tingping-producer

`agent.py` plays the part of a desktop accounting connector. Each voucher file dropped into a folder becomes a push notification for everyone in the company.

Events go to a local SQLite outbox (`agent_outbox.db`) before anything is sent, so they survive a laptop going offline, the server restarting, or the agent being killed.

```bash
pip install -r requirements.txt       # inside this repository: pip install -e ../../pypi/producer

python agent.py send --user alice --title "Hello" --body "From the agent"
python agent.py send --tenant comp_99 --title "Month closed" --data '{"route": "/reports"}'
python agent.py watch ./inbox --tenant comp_99
python agent.py status                 # pending and dead-lettered events
python agent.py retry-dead
```

In watch mode, drop files like this into `./inbox`:

```json
{ "number": "1042", "type": "Sales Invoice", "party": "Acme", "amount": 45000 }
```

All vouchers share the collapse key `comp_99_sync` with a 3 s window. A bulk import therefore shows up as one notification per window, carrying `collapsed_count`, rather than one per file. Each file's event id is derived from its name, so the server drops a file processed again within 24 hours as a duplicate.

Credentials are read from, in order:

- `--api-key`/`--api-secret`;
- `TINGPING_API_KEY`/`TINGPING_API_SECRET`;
- the `secrets.json` written by an example server (default `../python-server/data/secrets.json`; use `--secrets` for another path).

The endpoint defaults to `http://localhost:8000/tingping/dispatch` (`--endpoint` or `TINGPING_ENDPOINT` to change).
