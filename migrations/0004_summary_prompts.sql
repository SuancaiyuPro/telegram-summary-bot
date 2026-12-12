CREATE TABLE summary_prompts (
  owner TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  sealed TEXT NOT NULL
);
