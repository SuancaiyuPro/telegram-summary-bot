ALTER TABLE credentials ADD COLUMN scheduled_sharing INTEGER NOT NULL DEFAULT 0 CHECK(scheduled_sharing IN (0,1));
CREATE INDEX credentials_scheduled_pool ON credentials(sharing,scheduled_sharing,provider);

CREATE TABLE summary_retries (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  chat TEXT NOT NULL,
  sealed TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX summary_retries_expiry ON summary_retries(expires);
