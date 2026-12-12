CREATE TABLE processing_notices (
  id TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  next_attempt INTEGER NOT NULL,
  expires INTEGER NOT NULL
);

CREATE INDEX processing_notices_due ON processing_notices(next_attempt);
