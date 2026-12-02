ALTER TABLE orders ADD COLUMN public_token_expires_at TEXT;

-- Bereits verschickte Bestelllinks erhalten nach dem Update eine Übergangsfrist.
UPDATE orders SET public_token_expires_at = datetime('now', '+30 days') WHERE public_token <> '';
