-- Whole files at a PR's head, fetched when Hank expands context around a hunk.
CREATE TABLE pr_blobs (
  repo TEXT NOT NULL,
  sha TEXT NOT NULL,
  path TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (repo, sha, path)
);

-- The walkthrough Claude writes for a PR: an overview, then steps through the code in reading order.
CREATE TABLE review_walkthroughs (
  pr TEXT PRIMARY KEY REFERENCES prs (key) ON DELETE CASCADE,
  overview TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Steps replace the reading-plan stops: a markdown body, and a line range only when the step is about code.
CREATE TABLE review_steps (
  pr TEXT NOT NULL REFERENCES prs (key) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT,
  side TEXT CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  end_line INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pr, id)
);

INSERT INTO review_steps (pr, id, position, title, body, path, side, start_line, end_line, done)
SELECT pr, id, position, title, CASE WHEN look_for = '' THEN why ELSE why || char(10) || char(10) || '**Look for:** ' || look_for END,
       path, 'RIGHT', start_line, end_line, done
FROM review_stops;

DROP TABLE review_stops;
