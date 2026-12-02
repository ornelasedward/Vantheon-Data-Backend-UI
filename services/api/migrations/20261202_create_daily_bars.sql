-- Idempotent.
-- Closed daily bars (shared market data, final once the session ends) and how far each symbol's history is known.
-- Applied at API start in local development (src/db/migrate.ts); hand-run in any deployed environment.
-- Keyed by (symbol, date), not a uuid id: these rows are provider data, not something people create.
CREATE TABLE IF NOT EXISTS daily_bars (
  symbol      TEXT NOT NULL,
  date        TEXT NOT NULL,                   -- New York session date, YYYY-MM-DD
  t           INTEGER NOT NULL,                -- bar open time, UTC ms (Candle.t)
  o           REAL NOT NULL,
  h           REAL NOT NULL,
  l           REAL NOT NULL,
  c           REAL NOT NULL,
  v           REAL NOT NULL,
  source      TEXT NOT NULL,                   -- 'alpaca-iex'
  adjustment  TEXT NOT NULL CHECK (adjustment IN ('raw','split')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (symbol, date)
);

-- One contiguous known span per symbol: every New York date in [first_date, last_date] has been asked of the
-- provider, so weekends, holidays and pre-IPO days inside it are never re-fetched.
CREATE TABLE IF NOT EXISTS daily_bar_spans (
  symbol      TEXT PRIMARY KEY,
  first_date  TEXT NOT NULL,
  last_date   TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (first_date <= last_date)
);
