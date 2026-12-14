-- A walkthrough is its own document, so one can run through a whole stack, across repos.
CREATE TABLE walkthroughs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  overview TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The PRs a walkthrough covers, in reading order.
CREATE TABLE walkthrough_prs (
  walkthrough TEXT NOT NULL REFERENCES walkthroughs (id) ON DELETE CASCADE,
  pr TEXT NOT NULL REFERENCES prs (key),
  position INTEGER NOT NULL,
  PRIMARY KEY (walkthrough, pr)
);

-- A step with no pr is prose about the whole walkthrough.
CREATE TABLE walkthrough_steps (
  walkthrough TEXT NOT NULL REFERENCES walkthroughs (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  pr TEXT REFERENCES prs (key),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT,
  side TEXT CHECK (side IN ('LEFT', 'RIGHT')),
  start_line INTEGER,
  end_line INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  anchor_text TEXT,
  sha TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (walkthrough, id)
);
CREATE INDEX walkthrough_steps_pr ON walkthrough_steps (pr);

INSERT INTO walkthroughs (id, title, overview, updated_at)
SELECT w.pr, p.title, w.overview, w.updated_at FROM review_walkthroughs w JOIN prs p ON p.key = w.pr;
INSERT INTO walkthrough_prs (walkthrough, pr, position) SELECT pr, pr, 0 FROM review_walkthroughs;
INSERT INTO walkthrough_steps (walkthrough, id, position, pr, title, body, path, side, start_line, end_line, done, anchor_text, sha, stale)
SELECT pr, id, position, pr, title, body, path, side, start_line, end_line, done, anchor_text, sha, stale FROM review_steps
WHERE pr IN (SELECT pr FROM review_walkthroughs);

DROP TABLE review_steps;
DROP TABLE review_walkthroughs;
