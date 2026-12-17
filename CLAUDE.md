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
- Notes: add to a note with `notes.append`; to rewrite one, read it with `notes.get` and pass its
  `updated_at` as `expected_updated_at`, so an edit Hank is making isn't overwritten.
- Canvas: push a document for Hank with `canvas.put` (blocks: markdown, callout, code, diff, table,
  checklist, stats, chart; stable ids), then change single blocks with `canvas.set_block` /
  `canvas.patch_block` and he sees them update in place. Pass `notify` to send a desktop notification.
  His questions arrive on the `questions` topic (`hq events --topic questions` under Monitor) and in
  `canvas.questions`; answer with `canvas.comment`.
- Reviews: `hq review.guide` (or the `review_guide` tool) is the how-to. In short: `review.open`, read the
  code from a local checkout, then `review.set_walkthrough` (one PR, or a whole stack across repos: `prs`,
  and a `pr` on each code step) with steps located by `match` text rather than line numbers, and read the per-step report it returns to check each step landed where you meant. Steps
  follow their code across pushes (`review.open` with `refresh` after pushing a fix; `review.walkthrough`
  shows any that went stale); edit one with `review.set_step`. Point Hank's screen with `review.focus`.
  Notes and answers go in `review.comment`, comments meant for GitHub in `review.draft`: drafts stay
  local, and only Hank posts them, from the UI. His questions arrive on the `questions` topic
  (`kind: "review"`) and in `review.questions`.
- Todos: to file a review item for Hank, call `todos.add` with `text`, a markdown `note` (what to
  review and why) and `attachments`, in one call:
  `hq todos.add --text "Review the 1.11 plan" --note "..." --attachments '[{"session":"'$CLAUDE_CODE_HOST_SESSION_ID'"},{"file":"/abs/path/plan.md"},"https://github.com/o/r/pull/1"]'`.
  An attachment is a Claude Code session id (`local_…`; your own is in `$CLAUDE_CODE_HOST_SESSION_ID`),
  an absolute file path (markdown renders in hq), or a `claude:` or `https:` URL; give it as a string
  or as `{session|file|url, label}`. Change them later with `todos.attach` / `todos.detach`, the note
  with `todos.update --note`, and read one back with `todos.get`.
- CLI: `hq ops`, `hq help <op>` (description and inputs), `hq <op> --key value`, `hq events --topic todos` (one JSON event per line; run it
  under Monitor to be woken by changes Hank makes in the UI).

## Desktop app

`shell/` is an Electron app (`/Applications/Hankquarters.app`) that opens native windows onto the
daemon's UI: vibrancy sidebar, inset traffic lights, native menus and context menus, a menu bar
item with today's open count, ⌥⇧Space quick capture, notifications from `notify` events, and
pop-out windows. The UI reaches native features only through `window.hqDesktop` (`ui/lib/desktop.ts`)
and must keep working in a plain browser without it.

- UI changes need no app rebuild: the window reloads when the daemon's release changes.
- `hq upgrade` rebuilds and reinstalls the app only when files under `shell/` change.
- `bun run shell:dev` opens a dev copy of the app against the dev instance (port 4801). Add
  `--remote-debugging-port=9333` to the electron command to inspect it over CDP.
- Design for a Mac app, not a page: system font and metrics, no hover-reveal controls, keyboard
  first, native context menus for row actions, optimistic updates, views stay mounted.

## Diff rendering

Diffs are a flat row list built by the daemon (`server/diff/rows.ts`) and drawn by
`ui/diff/DiffViewport.ts`, which keeps a fixed pool of DOM nodes. Keep per-row work out of React
and keep highlighting on the server. `#diff-bench` measures it.
