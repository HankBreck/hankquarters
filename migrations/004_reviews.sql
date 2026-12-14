-- Pull requests synced from GitHub. `key` is "owner/repo#number".
CREATE TABLE prs (
  key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  author TEXT NOT NULL,
  state TEXT NOT NULL,
  is_draft INTEGER NOT NULL DEFAULT 0,
  base_ref TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  changed_files INTEGER NOT NULL DEFAULT 0,
  review_decision TEXT,
  checks TEXT,
  role TEXT NOT NULL CHECK (role IN ('author', 'reviewer', 'other')),
  gh_updated_at TEXT NOT NULL,
  listed_at TEXT NOT NULL,
  -- Set when files and threads were last fetched; NULL until the PR is first opened.
  synced_at TEXT,
  synced_sha TEXT,
  opened_at TEXT
);
CREATE INDEX prs_repo_head ON prs (repo, head_ref);

-- Per-file patches at synced_sha; rows are rendered from these on demand.
CREATE TABLE pr_files (
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  path TEXT NOT NULL,
  old_path TEXT,
  status TEXT NOT NULL,
  additions INTEGER NOT NULL,
  deletions INTEGER NOT NULL,
  patch TEXT,
  PRIMARY KEY (pr, path)
);

-- Review threads already on GitHub (people and bots). Replaced on every sync.
CREATE TABLE pr_gh_threads (
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  id TEXT NOT NULL,
  path TEXT NOT NULL,
  side TEXT NOT NULL,
  line INTEGER,
  start_line INTEGER,
  resolved INTEGER NOT NULL,
  outdated INTEGER NOT NULL,
  comments TEXT NOT NULL,
  PRIMARY KEY (pr, id)
);

-- Local threads between Hank and Claude, anchored to a line at a commit. `line_text` lets the
-- anchor follow its line across pushes; a thread whose line is gone becomes outdated.
CREATE TABLE review_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  path TEXT,
  side TEXT CHECK (side IN ('LEFT', 'RIGHT')),
  line INTEGER,
  start_line INTEGER,
  line_text TEXT,
  sha TEXT NOT NULL,
  outdated INTEGER NOT NULL DEFAULT 0,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX review_threads_pr ON review_threads (pr);

CREATE TABLE review_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread INTEGER NOT NULL REFERENCES review_threads (id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('hank', 'claude')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX review_messages_thread ON review_messages (thread, id);

-- Comments waiting to go to GitHub. Nothing is posted until Hank submits the review.
CREATE TABLE review_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  path TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
  line INTEGER NOT NULL,
  start_line INTEGER,
  line_text TEXT,
  sha TEXT NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('hank', 'claude')),
  outdated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  submitted_at TEXT
);
CREATE INDEX review_drafts_pr ON review_drafts (pr);

-- Claude's reading plan: ordered stops through the diff.
CREATE TABLE review_stops (
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  look_for TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pr, id)
);
