CREATE TABLE bot_policy (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

ALTER TABLE schedules ADD COLUMN applied_interval INTEGER;
