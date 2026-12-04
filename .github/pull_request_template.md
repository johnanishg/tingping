## What and why

<!-- What changes, and the problem it solves. Link the issue if there is one. -->

## Protocol impact

- [ ] No wire-visible change (HTTP, WebSocket frames, push payloads, outbox schema, ids, signatures, backoff)
- [ ] Wire-visible change, and this PR updates **all** of: `PROTOCOL.md`, `tests/contract/` fixtures, the npm implementation, the PyPI implementation (and `tests/interop/` where fixtures cannot express it)

## Tests

- [ ] New or changed behaviour has tests: vitest for `npm/`, pytest for `pypi/`
- [ ] `npm run build && npm run typecheck && npm test` passes in `npm/`
- [ ] `pytest`, `ruff check`, `ruff format --check` and `mypy` pass in each touched `pypi/` package
- [ ] `pytest tests/interop` passes (when servers, producers or clients changed)

## Checklist

- [ ] No placeholders: no TODOs, stubs, dead code or fake data presented as real
- [ ] No new runtime dependency, or the reason is explained above
- [ ] READMEs and examples updated if the public API changed
