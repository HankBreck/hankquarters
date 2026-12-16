-- Existing rows keep their position (it already holds the list order) and get no priority,
-- no due date and no reminder.
ALTER TABLE todos ADD COLUMN priority TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high'));
-- A local calendar date, YYYY-MM-DD.
ALTER TABLE todos ADD COLUMN due_date TEXT;
-- UTC instants; reminded_at is set when the daemon has sent the notification.
ALTER TABLE todos ADD COLUMN remind_at TEXT;
ALTER TABLE todos ADD COLUMN reminded_at TEXT;

CREATE INDEX todos_pending_reminders ON todos (remind_at) WHERE remind_at IS NOT NULL AND reminded_at IS NULL;
