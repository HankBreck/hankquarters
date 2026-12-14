# hankquarters

Hank's personal command center: one local Bun daemon (SQLite, WAL) serving a React UI, an MCP
endpoint and the `hq` CLI. Everything is an **op** defined once in `server/ops/` and exposed to all
three. Mutating ops call `ctx.emit(topic)` so every open UI updates live.

## Instances

| | Port | Data | Started by |
|---|---|---|---|
| live | 4800 | `~/Library/Application Support/hankquarters/` | launchd (`com.hankquarters.daemon`), runs `releases/<id>` via the `current` symlink |
| dev | 4801 | `.dev-data/` in the checkout (snapshot of live) | `bun run dev` (`--fresh` re-snapshots, `--empty` starts blank) |
| upgrade candidate | 4802 | temp snapshot | `hq upgrade` |

Never point a dev instance at the live data directory.

## Working on it

- Add a feature: write ops in `server/ops/<area>.ts`, register them in `server/ops/index.ts`, add a
  migration in `migrations/NNN_name.sql` if the schema changes, then a view in `ui/views/`.
- UI reads go through `useOp(name, input, topics)`; writes through `call(name, input)`.
- `bun test` (well under a second) and `bun run typecheck` must pass; `hq upgrade` runs both again.
- Verify UI changes on the dev instance in the browser pane before promoting.
- Claude may run `hq upgrade` to promote a checkout to live. It tests the release, boots it on a
  snapshot of live data, backs up the live DB, swaps, and rolls back if the new release fails.

## Using it from a Claude session

- MCP: `http://127.0.0.1:4800/mcp` (tool names are op names with `_` for `.`).
- CLI: `hq ops`, `hq <op> --key value`, `hq events --topic todos` (one JSON event per line; run it
  under Monitor to be woken by changes Hank makes in the UI).

## Diff rendering

Diffs are a flat row list built by the daemon (`server/diff/rows.ts`) and drawn by
`ui/diff/DiffViewport.ts`, which keeps a fixed pool of DOM nodes. Keep per-row work out of React
and keep highlighting on the server. `#diff-bench` measures it.
