ALTER TABLE newsletter_subscriptions
  ADD COLUMN confirmation_used INTEGER NOT NULL DEFAULT 0 CHECK (confirmation_used IN (0, 1));
UPDATE newsletter_subscriptions SET confirmation_used = 1
  WHERE confirmed_at IS NOT NULL OR unsubscribed_at IS NOT NULL;

-- Bereits ausgelieferte Abmeldelinks bleiben beim Versand neuer Links gültig.
CREATE TABLE newsletter_unsubscribe_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO newsletter_unsubscribe_tokens (token_hash, email, created_at)
  SELECT token_hash, email, created_at FROM newsletter_unsubscribe;
INSERT OR IGNORE INTO newsletter_unsubscribe_tokens (token_hash, email, created_at)
  SELECT token_hash, email, created_at FROM newsletter_subscriptions;
DROP TABLE newsletter_unsubscribe;

CREATE INDEX idx_newsletter_deliveries_recipient ON newsletter_deliveries(campaign_id, email_hash);
