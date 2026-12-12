CREATE TABLE group_policy (
  group_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (group_id, key)
);

ALTER TABLE chats ADD COLUMN full_read_since INTEGER;
ALTER TABLE chats ADD COLUMN read_membership_at INTEGER NOT NULL DEFAULT 0;
