CREATE TABLE canvases (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE canvas_blocks (
  canvas TEXT NOT NULL REFERENCES canvases (slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position REAL NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (canvas, id)
);

CREATE TABLE canvas_comments (
  id INTEGER PRIMARY KEY,
  canvas TEXT NOT NULL REFERENCES canvases (slug) ON DELETE CASCADE,
  block TEXT,
  author TEXT NOT NULL CHECK (author IN ('hank', 'claude')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX canvas_comments_thread ON canvas_comments (canvas, block, id);
