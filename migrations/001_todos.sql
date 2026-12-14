CREATE TABLE todos (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  list TEXT NOT NULL DEFAULT 'today' CHECK (list IN ('today', 'backlog')),
  position REAL NOT NULL,
  done_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX todos_list_position ON todos (list, position);
