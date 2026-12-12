CREATE TABLE workers_ai_usage (
  day INTEGER PRIMARY KEY,
  estimated_neurons INTEGER NOT NULL CHECK (estimated_neurons >= 0)
);
