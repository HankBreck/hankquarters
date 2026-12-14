# hankquarters

A personal command center for macOS: notes, todos, a canvas Claude can write to, and a pull
request reviewer with walkthroughs that span stacks of PRs. It runs as one local Bun daemon with a
SQLite database, served to a React UI, a native Mac app, an MCP endpoint for Claude Code, and the
`hq` command line. Everything stays on your machine; GitHub is reached through your own `gh` login.

## Getting started

These steps are written so a person or Claude Code can follow them top to bottom. Each step ends
with a check; don't go on until it passes.

### 1. Requirements

- macOS on Apple Silicon or Intel. The daemon runs under launchd and the desktop app is a Mac app.
- About 1 GB of free disk space (the desktop app bundles Electron).

### 2. Install the tools

**Xcode Command Line Tools** (for `git`):

```bash
xcode-select -p || xcode-select --install
```

`xcode-select --install` opens a system dialog; finish it before going on.
Check: `git --version` prints a version.

**Homebrew** (to install the GitHub CLI), if `brew --version` fails:

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

Follow the "Next steps" it prints to put `brew` on your PATH, then open a new terminal.
Check: `brew --version` prints a version.

**Bun:**

```bash
curl -fsSL https://bun.sh/install | bash
```

Open a new terminal (the installer adds `~/.bun/bin` to your shell profile).
Check: `bun --version` prints 1.3 or later.

**GitHub CLI**, signed in:

```bash
brew install gh
```

```bash
gh auth login
```

Choose GitHub.com, HTTPS, and log in with a web browser. The default scopes (`repo`, `read:org`)
are what the reviewer needs. Check: `gh auth status` shows you logged in.

**`~/.local/bin` on your PATH** (where `hq` is installed). If `echo $PATH` doesn't include it:

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
```

Then open a new terminal.

### 3. Get the code

Clone it somewhere permanent. `hq upgrade` looks for the checkout at `~/git/hankquarters` when it
isn't run from inside one.

```bash
mkdir -p ~/git && git clone https://github.com/HankBreck/hankquarters.git ~/git/hankquarters
```

```bash
cd ~/git/hankquarters && bun install
```

Check: `bun test` passes and `bun run typecheck` prints no errors.

### 4. Install the live instance

```bash
cd ~/git/hankquarters && bun scripts/upgrade.ts
```

This copies the checkout into a release under `~/Library/Application Support/hankquarters/`,
tests it, starts it under launchd on port 4800 (it restarts on login and after crashes), links
the `hq` command into `~/.local/bin`, and builds and opens `/Applications/Hankquarters.app`. The
first run takes a few minutes while it downloads Electron. It ends with `✓ Upgrade complete.`

Check:

```bash
hq status
```

It prints `"ok": true` and the release id. The app opens on its own; you can also open
http://127.0.0.1:4800 in a browser.

### 5. Connect Claude Code (optional)

Claude Code sessions can post review walkthroughs, notes and canvases to the app over MCP:

```bash
claude mcp add --transport http --scope user hq http://127.0.0.1:4800/mcp
```

Check: `claude mcp list` shows `hq` as connected. In a Claude Code session, `hq review.guide`
explains how to post a walkthrough of a pull request or a stack.

## Using it

- **Reviews:** paste a PR link (or `owner/repo#123`) into the Reviews view, or ask Claude Code to
  write a walkthrough of a PR or a stack of PRs. ← and → move between steps, Return marks a step
  read, Space marks it and moves on. Comments you draft stay local until you submit them from the
  app.
- **Quick capture:** ⌥⇧Space from anywhere. **Command palette:** ⌘K. **Hide the sidebar:** ⌃⌘S.
- **CLI:** `hq ops` lists every operation, and `hq help <op>` describes one.

## Updating

```bash
cd ~/git/hankquarters && git pull && hq upgrade
```

`hq upgrade` tests the new release against a copy of your data, backs up the database, and rolls
back on its own if the new release fails to start.

## Where things live

| What | Where |
|---|---|
| Your data (SQLite) and backups | `~/Library/Application Support/hankquarters/` |
| Logs | `~/Library/Application Support/hankquarters/logs/` |
| Daemon | launchd agent `com.hankquarters.daemon` (`~/Library/LaunchAgents/`) |
| Desktop app | `/Applications/Hankquarters.app` |
| CLI | `~/.local/bin/hq` |

## Working on it

`bun run dev --fresh` starts a development copy on port 4801 against a snapshot of your data, so
changes never touch the live instance until `hq upgrade`. `CLAUDE.md` describes the architecture
for Claude Code sessions.

## Uninstalling

```bash
launchctl bootout gui/$(id -u)/com.hankquarters.daemon; rm ~/Library/LaunchAgents/com.hankquarters.daemon.plist ~/.local/bin/hq; rm -rf /Applications/Hankquarters.app
```

Your data stays in `~/Library/Application Support/hankquarters/`; delete that folder too to
remove everything.
