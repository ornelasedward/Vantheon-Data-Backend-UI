-- Idempotent.
-- Watchlists people keep: one default list per user (user_id NULL until auth exists) and its symbols in order.
-- Applied at API start in local development (src/db/migrate.ts); hand-run in any deployed environment.
-- Rows hold membership only; prices come from the cached market reads, never from here.
CREATE TABLE IF NOT EXISTS watchlists (
  id          TEXT PRIMARY KEY,                -- uuid v4
  user_id     TEXT NULL,                       -- until auth exists
  name        TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at  TEXT NULL
);
-- At most one live default list per user (and one for the pre-auth NULL user).
CREATE UNIQUE INDEX IF NOT EXISTS watchlists_user_default_idx ON watchlists (IFNULL(user_id, '')) WHERE is_default = 1 AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS watchlist_items (
  id            TEXT PRIMARY KEY,              -- uuid v4
  watchlist_id  TEXT NOT NULL REFERENCES watchlists (id) ON DELETE CASCADE,
  symbol        TEXT NOT NULL,                 -- uppercase, same rule as /api/symbols/:symbol
  position      INTEGER NOT NULL,              -- 0,1,2… display order
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at    TEXT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS watchlist_items_list_symbol_idx ON watchlist_items (watchlist_id, symbol) WHERE deleted_at IS NULL;

-- Seed: the default list with NVDA, AAPL, TSLA, MSFT, AMZN. Fixed ids so a re-run inserts nothing.
INSERT INTO watchlists (id, user_id, name, is_default)
SELECT 'b6f1c2d4-5a7e-4c3b-9d1f-2e8a6c4b0001', NULL, 'Watchlist', 1
WHERE NOT EXISTS (SELECT 1 FROM watchlists WHERE id = 'b6f1c2d4-5a7e-4c3b-9d1f-2e8a6c4b0001');

INSERT INTO watchlist_items (id, watchlist_id, symbol, position)
SELECT seed.id, 'b6f1c2d4-5a7e-4c3b-9d1f-2e8a6c4b0001', seed.symbol, seed.position
FROM (
  SELECT '0d3e5f6a-1b2c-4d3e-8f4a-5b6c7d8e0001' AS id, 'NVDA' AS symbol, 0 AS position
  UNION ALL SELECT '0d3e5f6a-1b2c-4d3e-8f4a-5b6c7d8e0002', 'AAPL', 1
  UNION ALL SELECT '0d3e5f6a-1b2c-4d3e-8f4a-5b6c7d8e0003', 'TSLA', 2
  UNION ALL SELECT '0d3e5f6a-1b2c-4d3e-8f4a-5b6c7d8e0004', 'MSFT', 3
  UNION ALL SELECT '0d3e5f6a-1b2c-4d3e-8f4a-5b6c7d8e0005', 'AMZN', 4
) AS seed
WHERE NOT EXISTS (SELECT 1 FROM watchlist_items WHERE id = seed.id);
