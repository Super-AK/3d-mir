import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/mailer.js', () => ({ sendMail: vi.fn().mockResolvedValue({ delivered: true }) }));

const directory = fs.mkdtempSync(path.join(os.tmpdir(), '3d-mir-stripe-attempts-'));
process.env.DATA_DIR = directory;
process.env.DB_PATH = path.join(directory, 'db.sqlite');
process.env.STRIPE_SECRET_KEY = 'sk_test_stripe_attempt_fixture';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_stripe_attempt_fixture';
process.env.PAYMENT_BASE_URL = 'http://dev.example.test';

const { closeDb, getDb } = await import('../../src/db/index.js');
const { migrate } = await import('../../src/db/migrate.js');
const { config } = await import('../../src/config.js');
const { applyStripeEvent, createPaymentForOrder, getPaymentOrderById, getPaymentOrderByAccess } = await import('../../src/lib/payments/index.js');

beforeAll(() => migrate());
afterAll(() => {
  vi.unstubAllGlobals();
  closeDb();
  fs.rmSync(directory, { recursive: true, force: true });
});

function stripeOrder(number: string) {
  const id = Number(getDb().prepare(`INSERT INTO orders
    (order_number, email, first_name, last_name, street, zip, city, country,
     payment_provider, payment_method, shipping_method, total_cents, public_token)
    VALUES (?, 'kontakt@example.de', 'Test', 'Kunde', 'Testweg', '75328',
     'Schömberg', 'DE', 'stripe', 'paypal', 'Test', 1299, ?)`).run(number, number).lastInsertRowid);
  return getPaymentOrderById(id)!;
}

it('verwendet bei parallelem Start eine logische Session und ignoriert alte Fehler nach einem Wechsel', async () => {
  const order = stripeOrder('TEST-STRIPE');
  const id = order.id;
  const keys: string[] = [];
  const expirationTimes: string[] = [];
  const sessions = new Map<string, { id: string; url: string; status: string; metadata: Record<string, string> }>();
  const provider = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') {
      return Response.json([...sessions.values()].find((session) => url.endsWith('/' + session.id)));
    }
    const key = new Headers(init.headers).get('Idempotency-Key')!;
    const body = new URLSearchParams(String(init.body));
    keys.push(key);
    expirationTimes.push(body.get('expires_at')!);
    if (!sessions.has(key)) {
      const sessionId = `cs_test_versuch_${sessions.size + 1}`;
      sessions.set(key, {
        id: sessionId, status: 'open', url: `https://checkout.stripe.com/${sessionId}`,
        metadata: { order_id: String(id), checkout_attempt: body.get('metadata[checkout_attempt]')! },
      });
    }
    return Response.json(sessions.get(key));
  });
  vi.stubGlobal('fetch', provider);

  const [first, repeated] = await Promise.all([createPaymentForOrder(order), createPaymentForOrder(order)]);
  expect(first).toEqual(repeated);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(1);
  expect(new Set(expirationTimes).size).toBe(1);
  expect(await createPaymentForOrder(order)).toEqual(first);
  expect(keys).toHaveLength(2);

  const previous = sessions.get(keys[0]!)!;
  previous.status = 'expired';
  const next = await createPaymentForOrder(order);
  expect(next.reference).not.toBe(first!.reference);
  await applyStripeEvent({
    id: 'evt_previous_expired', type: 'checkout.session.expired', data: { object: previous },
  });
  expect(getPaymentOrderById(id)).toMatchObject({ payment_status: 'in_bearbeitung', payment_reference: next.reference });

  const token = '91b4873291b4873291b4873291b48732';
  getDb().prepare('UPDATE orders SET public_token = ? WHERE id = ?').run(token, id);
  expect(getPaymentOrderByAccess(order.order_number, token)?.id).toBe(id);
  getDb().prepare("UPDATE orders SET public_token_expires_at = datetime('now') WHERE id = ?").run(id);
  expect(getPaymentOrderByAccess(order.order_number, token)).toBeNull();
});

it('behält eine schon empfangene Fehlermeldung bei, wenn die Checkout-Antwort später eintrifft', async () => {
  const order = stripeOrder('TEST-STRIPE-VERSPAETET');
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    const session = {
      id: 'cs_test_verzoegert', status: 'open', url: 'https://checkout.stripe.com/cs_test_verzoegert',
      metadata: { order_id: String(order.id), checkout_attempt: body.get('metadata[checkout_attempt]')! },
    };
    await applyStripeEvent({
      id: 'evt_verzoegert', type: 'checkout.session.async_payment_failed', data: { object: session },
    });
    return Response.json(session);
  }));

  expect(await createPaymentForOrder(order)).toEqual({ redirectUrl: null, reference: 'cs_test_verzoegert' });
  expect(getPaymentOrderById(order.id)?.payment_status).toBe('fehlgeschlagen');
});

it('trennt eine DEV-Zahlung anhand der Bestellnummer von der Produktion', async () => {
  const order = stripeOrder('DEV-B-2026-ABCDE');
  const original = config.devCheckoutEnabled;
  config.devCheckoutEnabled = true;
  try {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('client_reference_id')).toBe(order.order_number);
      expect(body.has('metadata[order_id]')).toBe(false);
      expect(body.has('payment_intent_data[metadata][order_id]')).toBe(false);
      expect(new URL(body.get('success_url')!).hostname).toBe('dev.example.test');
      return Response.json({ id: 'cs_test_dev', status: 'open', url: 'https://checkout.stripe.com/cs_test_dev' });
    }));
    await createPaymentForOrder(order);
    expect(await applyStripeEvent({ id: 'evt_prod', type: 'checkout.session.expired', data: {
      object: { id: 'cs_test_prod', client_reference_id: 'B-2026-ABCDE', metadata: { order_id: String(order.id) } },
    } })).toMatchObject({ changed: false });
    expect(await applyStripeEvent({ id: 'evt_dev', type: 'checkout.session.expired', data: {
      object: { id: 'cs_test_dev', client_reference_id: order.order_number },
    } })).toMatchObject({ changed: true, orderId: order.id });
  } finally {
    config.devCheckoutEnabled = original;
  }
});
