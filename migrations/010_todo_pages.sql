ALTER TABLE todos ADD COLUMN note TEXT NOT NULL DEFAULT '';

CREATE TABLE todo_attachments (
  id INTEGER PRIMARY KEY,
  todo_id INTEGER NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'file', 'url')),
  target TEXT NOT NULL,
  label TEXT,
  position REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX todo_attachments_todo ON todo_attachments (todo_id, position);
