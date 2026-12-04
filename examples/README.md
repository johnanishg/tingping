# Examples

Four small apps that fit together into a full tingping setup:

| Example | What it shows |
| --- | --- |
| [`python-server`](python-server) | `tingping-core` on FastAPI with a SQLite device table, demo auth and generated VAPID keys |
| [`node-server`](node-server) | the same with `@tingping/core` on `node:http` and `node:sqlite` |
| [`react-app`](react-app) | a React app with `@tingping/web`: live notifications, Web Push opt-in, notification taps |
| [`python-agent`](python-agent) | a desktop sync agent that turns local files into notifications with `tingping-producer` |

## Run the whole thing

Use either server. The examples install the packages from this repository, so build the npm packages once first (`cd npm && npm ci && npm run build`).

```bash
# 1. A server (port 8000) ...
cd examples/python-server
python -m venv .venv && .venv/bin/pip install -e "../../pypi/core[webpush]" uvicorn
.venv/bin/uvicorn app:app --port 8000

#    ... or the Node one (port 3000)
cd examples/node-server && npm install && npm start

# 2. The web app (http://localhost:5173), pointed at your server
cd examples/react-app && npm install
VITE_TINGPING_URL=http://localhost:8000/tingping npm run dev

# 3. Send something (it reads the producer secret the server generated)
cd examples/python-agent
python agent.py send --user alice --title "Hello" --body "From the agent"
python agent.py watch ./inbox --tenant comp_99     # then drop voucher JSON files into ./inbox
```

For the Node server, give the agent `--endpoint http://localhost:3000/tingping/dispatch --secrets ../node-server/data/secrets.json`.

Sign in to the web app as `alice`, then send to `--user alice`, or to `--tenant comp_99` (every demo user belongs to that company). Click **Enable notifications** and close the tab: the next event arrives as a system notification through Web Push.

The servers' `demo_authenticate` / `demoAuthenticate` trusts whatever user name the browser sends. Replace it with your real session or JWT check before using this code for anything else.
