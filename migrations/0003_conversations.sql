CREATE TABLE conversations (
  user_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  title TEXT,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, conversation_id)
);
