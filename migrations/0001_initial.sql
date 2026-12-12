CREATE TABLE people (
  id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  username_tag TEXT,
  started INTEGER NOT NULL DEFAULT 0,
  admin INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX people_username ON people(username_tag) WHERE username_tag IS NOT NULL;

CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  present INTEGER NOT NULL DEFAULT 1,
  blocked INTEGER NOT NULL DEFAULT 0,
  pool_disabled INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE managed_chats (
  person TEXT NOT NULL,
  chat TEXT NOT NULL REFERENCES chats(id),
  PRIMARY KEY (person, chat)
);
CREATE INDEX managed_chats_chat ON managed_chats(chat);

CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES people(id),
  provider TEXT NOT NULL,
  sealed TEXT NOT NULL,
  preferred INTEGER NOT NULL DEFAULT 0,
  sharing INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'requests',
  cap INTEGER NOT NULL DEFAULT 10,
  reset_hours INTEGER NOT NULL DEFAULT 0,
  anchor INTEGER NOT NULL,
  github TEXT,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX credentials_owner ON credentials(owner, preferred DESC);
CREATE INDEX credentials_pool ON credentials(sharing, provider);
CREATE TABLE usage_windows (
  credential TEXT NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
  window TEXT NOT NULL,
  used INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (credential, window)
);
CREATE TABLE usage_totals (
  credential TEXT PRIMARY KEY REFERENCES credentials(id) ON DELETE CASCADE,
  requests INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
  owner TEXT PRIMARY KEY,
  view TEXT NOT NULL,
  sealed TEXT,
  expires INTEGER NOT NULL
);
CREATE TABLE forms (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE TABLE schedules (
  chat TEXT PRIMARY KEY REFERENCES chats(id),
  owner TEXT NOT NULL REFERENCES people(id),
  mode TEXT NOT NULL CHECK(mode IN ('interval', 'daily')),
  setting TEXT NOT NULL,
  zone TEXT NOT NULL,
  credential TEXT REFERENCES credentials(id) ON DELETE SET NULL,
  use_pool INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  collect_from INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  next_due INTEGER NOT NULL,
  lease TEXT,
  lease_until INTEGER,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX schedules_due ON schedules(active, next_due);

CREATE TABLE chat_events (
  chat TEXT NOT NULL REFERENCES chats(id),
  message INTEGER NOT NULL,
  at INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  sealed TEXT,
  PRIMARY KEY(chat, message)
);
CREATE INDEX chat_events_period ON chat_events(chat, at);
CREATE INDEX chat_events_expiry ON chat_events(at);

CREATE TABLE inbox (
  id INTEGER PRIMARY KEY,
  sealed TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  created INTEGER NOT NULL
);
CREATE INDEX inbox_pending ON inbox(state, created);

CREATE TABLE changes (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  sealed TEXT,
  expires INTEGER NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE broadcasts (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  target TEXT NOT NULL,
  sealed TEXT,
  created INTEGER NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0,
  reported INTEGER NOT NULL DEFAULT 0,
  undo_reported INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE deliveries (
  broadcast TEXT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER,
  message INTEGER,
  PRIMARY KEY(broadcast, kind, recipient)
);
CREATE INDEX deliveries_state ON deliveries(state, broadcast);
