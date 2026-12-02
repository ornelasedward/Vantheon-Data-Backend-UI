-- Idempotent.
-- Chat history: one conversation per chat thread, its user and agent messages, and the card each reply showed.
-- Applied at API start in local development (src/db/migrate.ts); hand-run in any deployed environment.
CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,                -- uuid v4 from crypto.randomUUID()
  user_id     TEXT NULL,                       -- until auth exists
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at  TEXT NULL
);
CREATE INDEX IF NOT EXISTS conversations_user_id_idx ON conversations (user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS messages (
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,           -- 0,1,2… per conversation; user and agent rows share a timestamp
  role             TEXT NOT NULL CHECK (role IN ('user','agent')),
  text             TEXT NOT NULL,
  card_type        TEXT NULL CHECK (card_type IN ('quote','view')),
  card_json        TEXT NULL,                  -- Quote or SymbolView JSON, as shown
  card_source      TEXT NULL,                  -- quote.source
  card_as_of       TEXT NULL,                  -- quote.asOf (data time, not save time)
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at       TEXT NULL,
  CHECK ((card_type IS NULL) = (card_json IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_conversation_position_idx ON messages (conversation_id, position);
