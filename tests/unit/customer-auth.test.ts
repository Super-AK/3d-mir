import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/mailer.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ delivered: true }),
}));

const dbPath = path.join('/tmp/opencode', `customer-auth-test-${process.pid}.sqlite`);
const dataDir = path.join('/tmp/opencode', `customer-auth-test-data-${process.pid}`);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
process.env.DATA_DIR = dataDir;
process.env.UPLOAD_DIR = path.join(dataDir, 'uploads');
process.env.LOG_DIR = path.join(dataDir, 'logs');
process.env.DB_PATH = dbPath;
process.env.SESSION_SECRET = 'customer-auth-test-session-secret-32';

const { getDb } = await import('../../src/db/index.js');
const { migrate } = await import('../../src/db/migrate.js');
const { ensureCustomer, getCustomerById, getCustomerByEmail, touchCustomer } = await import('../../src/lib/customers.js');
const { sendMail } = await import('../../src/lib/mailer.js');
const {
  canCompleteRegistration,
  completeRegistration,
  confirmEmailChange,
  customerCsrf,
  getCustomerSession,
  isStrongPassword,
  loginCustomer,
  registerCustomer,
  requestPasswordReset,
  resetPassword,
  verifyCustomerCsrf,
} = await import('../../src/lib/customer-auth.js');

function insertToken(customerId: string, kind: string, plain: string, payload = ''): void {
  const hash = crypto.createHash('sha256').update(plain).digest('hex');
  getDb()
    .prepare('INSERT INTO customer_auth_tokens (customer_id, kind, token_hash, payload, expires_at) VALUES (?, ?, ?, ?, datetime(\'now\', \'+1 hour\'))')
    .run(customerId, kind, hash, payload);
}

function sentRegistrationToken(): string {
  const mail = vi.mocked(sendMail).mock.lastCall?.[0];
  const token = mail?.text.match(/\/konto\/bestaetigen\/\?token=([a-f0-9]{64})/)?.[1];
  if (!token) throw new Error('Der Einrichtungslink fehlt in der Test-E-Mail.');
  return token;
}

beforeAll(() => {
  migrate();
});

afterAll(() => {
  getDb().close();
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${dbPath}${suffix}`);
    } catch {
      // Datei existiert nicht mehr.
    }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('Kundenkonten', () => {
  it('prüft die Passwortstärke', () => {
    expect(isStrongPassword('1234567890')).toBe(false);
    expect(isStrongPassword('password')).toBe(false);
    expect(isStrongPassword('MeinSicheresPasswort1')).toBe(true);
  });

  it('richtet das Konto erst mit dem per E-Mail zugestellten Link und einem Passwort ein', async () => {
    const email = 'registrierung@example.de';
    const { buildApp } = await import('../../src/app.js');
    const app = await buildApp();
    const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' };
    try {
      const request = await app.inject({
        method: 'POST',
        url: '/konto/registrieren/',
        headers: formHeaders,
        payload: new URLSearchParams({ email }).toString(),
      });
      expect(request.body).toContain('Wenn die Adresse registriert werden kann');
      expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({ to: email, copyToOperator: false }));

      const token = sentRegistrationToken();
      const page = await app.inject({ method: 'GET', url: `/konto/bestaetigen/?token=${token}` });
      expect(page.body).toContain('Konto einrichten');
      expect(page.body).toContain('name="password"');
      expect(page.headers['cache-control']).toBe('no-store');
      const customer = getCustomerByEmail(email)!;
      expect(customer.email_verified_at).toBeNull();
      expect(getDb().prepare('SELECT 1 FROM customer_accounts WHERE customer_id = ?').get(customer.id)).toBeUndefined();

      const password = 'EinSicheresPasswort123';
      const completion = await app.inject({
        method: 'POST',
        url: '/konto/bestaetigen/',
        headers: formHeaders,
        payload: new URLSearchParams({ token, password }).toString(),
      });
      expect(completion.body).toContain('Konto eingerichtet');
      expect(canCompleteRegistration(token)).toBe(false);
      expect(await loginCustomer(email, password)).not.toBeNull();
    } finally {
      await app.close();
    }
  });

  it('belässt die Zugangsdaten eines bestehenden bestätigten Kontos unverändert', async () => {
    const email = 'bestaetigt@example.de';
    const password = 'BestaetigtesKonto123';
    await registerCustomer(email);
    const token = sentRegistrationToken();
    expect(await completeRegistration(token, password)).toBe(true);

    const customer = getCustomerByEmail(email)!;
    const account = getDb().prepare('SELECT * FROM customer_accounts WHERE customer_id = ?');
    const before = account.get(customer.id);
    const sentCount = vi.mocked(sendMail).mock.calls.length;
    expect(await registerCustomer('  BESTAETIGT@example.de  ')).toEqual({ ok: true });
    expect(account.get(customer.id)).toEqual(before);
    expect(vi.mocked(sendMail)).toHaveBeenCalledTimes(sentCount);
    expect(await loginCustomer(email, password)).not.toBeNull();
  });

  it('übernimmt Gastkunden und schließt bei paralleler Bestätigung nur einmal ab', async () => {
    const email = 'gast-registrierung@example.de';
    const { customer } = ensureCustomer({ email, isGuest: true });
    getDb().prepare('INSERT INTO customer_accounts (customer_id, password_hash) VALUES (?, ?)').run(customer.id, '');
    insertToken(customer.id, 'reset', 'ausstehender-gast-reset');
    await registerCustomer(email);
    const first = sentRegistrationToken();
    await registerCustomer(email);
    const second = sentRegistrationToken();
    const results = await Promise.all([
      completeRegistration(first, 'ErstesSicheresPasswort123'),
      completeRegistration(second, 'ZweitesSicheresPasswort123'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(canCompleteRegistration(first)).toBe(false);
    expect(canCompleteRegistration(second)).toBe(false);
    expect(await resetPassword('ausstehender-gast-reset', 'EinAnderesPasswort123')).toBe(false);
    expect(getCustomerById(customer.id)).toMatchObject({ customer_no: customer.customer_no, is_guest: 0 });
  });

  it('verwirft alte Einrichtungslinks und Links zu einer inzwischen geänderten Adresse', async () => {
    const { customer } = ensureCustomer({ email: 'adresse-vorher@example.de' });
    const legacy = crypto.randomBytes(32).toString('hex');
    insertToken(customer.id, 'verify', legacy);
    expect(canCompleteRegistration(legacy)).toBe(false);
    await registerCustomer(customer.email);
    const beforeChange = sentRegistrationToken();
    expect(canCompleteRegistration(beforeChange)).toBe(true);
    touchCustomer(customer.id, { email: 'adresse-nachher@example.de' });

    expect(canCompleteRegistration(beforeChange)).toBe(false);
    expect(getCustomerById(customer.id)?.email_verified_at).toBeNull();
  });

  it('bestätigt E-Mail-Änderungen nur einmal', () => {
    const { customer } = ensureCustomer({ email: `verify-${Date.now()}@example.de`, isGuest: false });
    insertToken(customer.id, 'email_change', 'change-token-1', JSON.stringify({ email: 'neu@example.de', previousEmail: customer.email }));
    expect(confirmEmailChange('change-token-1')).toBe(true);
    expect(confirmEmailChange('change-token-1')).toBe(false);
    expect(getCustomerById(customer.id)?.email).toBe('neu@example.de');
  });

  it('verhindert Login vor Bestätigung und sperrt nach Fehlversuchen', async () => {
    const email = `login-${Date.now()}@example.de`;
    const { customer } = ensureCustomer({ email, isGuest: false });
    const hash = await import('argon2').then((argon2) =>
      argon2.hash('MeinSicheresPasswort1', { type: argon2.argon2id, memoryCost: 1024, timeCost: 2 }),
    );
    getDb().prepare('INSERT INTO customer_accounts (customer_id, password_hash) VALUES (?, ?)').run(customer.id, hash);
    expect(await loginCustomer(email, 'MeinSicheresPasswort1')).toBeNull(); // nicht bestätigt
    getDb().prepare("UPDATE customers SET email_verified_at = datetime('now') WHERE id = ?").run(customer.id);
    for (let i = 0; i < 5; i += 1) await loginCustomer(email, 'falsch');
    expect(await loginCustomer(email, 'MeinSicheresPasswort1')).toBeNull(); // gesperrt
    const row = getDb().prepare('SELECT failed_logins FROM customer_accounts WHERE customer_id = ?').get(customer.id) as { failed_logins: number };
    expect(row.failed_logins).toBeGreaterThanOrEqual(5);
  });

  it('richtet für Gastkunden beim Reset ein Konto ein', async () => {
    const email = `gast-${Date.now()}@example.de`;
    const { customer } = ensureCustomer({ email, isGuest: true });
    const before = getDb().prepare('SELECT customer_id FROM customer_accounts WHERE customer_id = ?').get(customer.id);
    expect(before).toBeUndefined();
    const result = await requestPasswordReset(email);
    expect(result.delivered).toBe(true);
    const account = getDb().prepare('SELECT password_hash FROM customer_accounts WHERE customer_id = ?').get(customer.id) as { password_hash: string };
    expect(account.password_hash).toBe('');
  });

  it('setzt das Passwort zurück und beendet alte Sitzungen', async () => {
    const { customer } = ensureCustomer({ email: `reset-${Date.now()}@example.de`, isGuest: false });
    insertToken(customer.id, 'reset', 'reset-token-1', customer.email);
    const hash = await import('argon2').then((argon2) =>
      argon2.hash('AltesPasswort123', { type: argon2.argon2id, memoryCost: 1024, timeCost: 2 }),
    );
    getDb().prepare('INSERT INTO customer_accounts (customer_id, password_hash) VALUES (?, ?)').run(customer.id, hash);
    getDb().prepare("INSERT INTO customer_sessions (id, customer_id, data, expires_at) VALUES ('old', ?, '{}', datetime('now', '+1 hour'))").run(customer.id);
    expect(await resetPassword('reset-token-1', 'NeuesPasswort123')).toBe(true);
    expect(getCustomerSession('old')).toBeNull();
    expect(await resetPassword('reset-token-1', 'NochmalPasswort1')).toBe(false); // einmalig
  });

  it('schützt Formulare mit CSRF', () => {
    const { customer } = ensureCustomer({ email: `csrf-${Date.now()}@example.de`, isGuest: false });
    const session = getCustomerSession(
      (() => {
        const id = 'csrf-session-test';
        getDb().prepare("INSERT INTO customer_sessions (id, customer_id, data, expires_at) VALUES (?, ?, ?, datetime('now', '+1 hour'))").run(id, customer.id, JSON.stringify({ csrf: 'abc123' }));
        return id;
      })(),
    )!;
    expect(customerCsrf(session)).toBe('abc123');
    expect(verifyCustomerCsrf(session, 'abc123')).toBe(true);
    expect(verifyCustomerCsrf(session, 'falsch')).toBe(false);
  });

  it('sperrt den Login und die Verwendung einer bestehenden Sitzung für blockierte Kunden', async () => {
    const email = 'sperre@example.de';
    const password = 'EinSicheresPasswort123';
    await registerCustomer(email);
    await completeRegistration(sentRegistrationToken(), password);
    const customer = getCustomerByEmail(email)!;
    const sessionId = await loginCustomer(email, password);
    expect(sessionId).not.toBeNull();
    touchCustomer(customer.id, { status: 'blocked' });
    expect(getCustomerSession(sessionId!)).toBeNull();
    expect(await loginCustomer(email, password)).toBeNull();
  });
});
