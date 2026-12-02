CREATE TABLE stripe_checkout_attempts (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0, 1))
);

-- Offene Sessions alter Bestellungen weiterverwenden.
INSERT INTO stripe_checkout_attempts (order_id, idempotency_key, expires_at, session_id)
SELECT id, '', 0, payment_reference
FROM orders
WHERE payment_provider = 'stripe' AND substr(payment_reference, 1, 3) = 'cs_';
