-- Steps carry the code they point at, so they can be found again after a push moves it.
ALTER TABLE review_steps ADD COLUMN anchor_text TEXT;
ALTER TABLE review_steps ADD COLUMN sha TEXT;
-- 1 when a push changed the code so much that the step's lines could not be found again.
ALTER TABLE review_steps ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;
