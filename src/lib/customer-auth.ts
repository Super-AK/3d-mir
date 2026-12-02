import crypto from 'node:crypto';
import argon2 from 'argon2';
import { z } from 'zod';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { getLogger } from './logger.js';
import { sendMail } from './mailer.js';
import {
  changeCustomerEmail, customerEmailAvailable, ensureCustomer, getCustomerByEmail, getCustomerById,
  normalizedEmail, revokeCustomerAccess, touchCustomer, writeCustomerAudit,
} from './customers.js';
import { queueWebhook } from './api-webhooks.js';

const ARGON_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

const COMMON_PASSWORDS = new Set([
  'password',
  'passwort',
  '1234567890',
  '123456789',
  '12345678',
  'qwertyuiop',
  'iloveyou',
  'admin1234',
  'testpasswort',
]);

type AuthRow = {
  customer_id: string;
  password_hash: string;
  failed_logins: number;
  locked_until: string | null;
  last_login_at: string | null;
};

type TokenRow = {
  id: number;
  customer_id: string;
  kind: 'verify' | 'reset' | 'email_change';
  payload: string;
  expires_at: string;
  used_at: string | null;
};

export type CustomerSession = {
  id: string;
  customerId: string;
  data: { csrf?: string };
  expiresAt: string;
};

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Versendet eine Kunden-Mail und macht SMTP-Fehler im Log sichtbar (ohne PII). */
async function sendCustomerMail(options: {
  subject: string;
  text: string;
  html?: string;
  to: string;
}): Promise<boolean> {
  try {
    // Einrichtungs-, Änderungs- und Reset-Links gehören nur ins Kundenpostfach.
    const result = await sendMail({ ...options, copyToOperator: false });
    if (!result.delivered && !result.savedTo) {
      getLogger().error({ subject: options.subject }, 'Kunden-E-Mail wurde nicht zugestellt');
      return false;
    }
    return true;
  } catch (error) {
    getLogger().error(
      { subject: options.subject, err: error instanceof Error ? error.message : 'unbekannter Fehler' },
      'Kunden-E-Mail fehlgeschlagen',
    );
    return false;
  }
}

function sqlUtc(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString().replace('T', ' ').slice(0, 19);
}

function issueToken(customerId: string, kind: TokenRow['kind'], payload = '', minutes = 60): string {
  const token = crypto.randomBytes(32).toString('hex');
  getDb()
    .prepare(
      `INSERT INTO customer_auth_tokens (customer_id, kind, token_hash, payload, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(customerId, kind, hashToken(token), payload, sqlUtc(minutes));
  return token;
}

function consumeToken(token: string, kind: TokenRow['kind']): TokenRow | null {
  const digest = hashToken(token);
  const row = getDb()
    .prepare(
      "SELECT * FROM customer_auth_tokens WHERE token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > datetime('now')",
    )
    .get(digest, kind) as TokenRow | undefined;
  if (!row) return null;
  const changed = getDb()
    .prepare('UPDATE customer_auth_tokens SET used_at = datetime(\'now\') WHERE id = ? AND used_at IS NULL')
    .run(row.id);
  return changed.changes === 1 ? row : null;
}

export function isStrongPassword(password: string): boolean {
  return password.length >= 10 && !COMMON_PASSWORDS.has(password.toLowerCase());
}

/** Verschickt einen Einrichtungslink, ohne Anmeldedaten zu ändern. */
export async function registerCustomer(email: string): Promise<{ ok: true }> {
  const normalized = normalizedEmail(email);
  const pending = getDb().transaction(() => {
    const { customer } = ensureCustomer({ email: normalized });
    if (customer.email !== normalized || customer.email_verified_at !== null || customer.status !== 'active') {
      return null;
    }
    return { customerId: customer.id, token: issueToken(customer.id, 'verify', normalized, 48 * 60) };
  }).immediate();
  if (!pending) return { ok: true };

  const { customerId, token } = pending;
  const link = `${config.site.baseUrl.replace(/\/$/, '')}/konto/bestaetigen/?token=${token}`;
  await sendCustomerMail({
    to: normalized,
    subject: 'Bitte E-Mail-Adresse bestätigen – 3D-MIR',
    text: `Bestätigen Sie Ihre E-Mail-Adresse und wählen Sie ein Passwort: ${link}\nDer Link ist 48 Stunden gültig.`,
    html: `<p>Bestätigen Sie Ihre E-Mail-Adresse und wählen Sie ein Passwort:</p><p><a href="${link}">Konto einrichten</a></p><p>Der Link ist 48 Stunden gültig.</p>`,
  });
  writeCustomerAudit('system', 'customer.register', { id: customerId });
  return { ok: true };
}

/** Ein Einrichtungslink gilt nur für die Adresse, an die er gesendet wurde. */
function registrationCustomerId(token: string): string | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const row = getDb().prepare(
    `SELECT t.customer_id FROM customer_auth_tokens t
     JOIN customers c ON c.id = t.customer_id
     WHERE t.token_hash = ? AND t.kind = 'verify' AND t.used_at IS NULL
       AND t.expires_at > datetime('now') AND t.payload = c.email AND c.email <> ''
       AND c.email_verified_at IS NULL AND c.status = 'active'`,
  ).get(hashToken(token)) as { customer_id: string } | undefined;
  return row?.customer_id ?? null;
}

export function canCompleteRegistration(token: string): boolean {
  return registrationCustomerId(token) !== null;
}

export async function completeRegistration(token: string, password: string): Promise<boolean> {
  if (!isStrongPassword(password) || !canCompleteRegistration(token)) return false;
  const hash = await argon2.hash(password, ARGON_OPTIONS);
  const db = getDb();

  return db.transaction(() => {
    // Nach dem asynchronen Hashing erneut prüfen, ob der Link noch zum Konto passt.
    const customerId = registrationCustomerId(token);
    if (!customerId) return false;

    db.prepare(
      `INSERT INTO customer_accounts (customer_id, password_hash) VALUES (?, ?)
       ON CONFLICT(customer_id) DO UPDATE SET password_hash = excluded.password_hash,
         failed_logins = 0, locked_until = NULL`,
    ).run(customerId, hash);
    touchCustomer(customerId, { is_guest: 0, email_verified_at: sqlUtc(0) });
    db.prepare(
      `UPDATE customer_auth_tokens SET used_at = datetime('now')
       WHERE customer_id = ? AND kind IN ('verify', 'reset') AND used_at IS NULL`,
    ).run(customerId);
    queueWebhook('customer.updated', customerId);
    writeCustomerAudit('system', 'customer.email_verified', { id: customerId });
    return true;
  }).immediate();
}

export function confirmEmailChange(token: string): boolean {
  return getDb().transaction(() => {
    const row = consumeToken(token, 'email_change');
    if (!row) return false;
    let payload: { email?: string; previousEmail?: string };
    try {
      payload = JSON.parse(row.payload || '{}') as typeof payload;
    } catch {
      return false;
    }
    const customer = getCustomerById(row.customer_id);
    if (customer?.status !== 'active' || customer.email !== payload?.previousEmail || typeof payload?.email !== 'string') return false;
    if (!changeCustomerEmail(customer.id, payload.email, true)) return false;
    queueWebhook('customer.updated', customer.id);
    writeCustomerAudit('system', 'customer.email_changed', { id: customer.id });
    return true;
  }).immediate();
}

export async function loginCustomer(email: string, password: string): Promise<string | null> {
  const customer = getCustomerByEmail(email);
  if (!customer || customer.status !== 'active') return null;
  const row = getDb().prepare('SELECT * FROM customer_accounts WHERE customer_id = ?').get(customer.id) as
    | AuthRow
    | undefined;
  if (!row || !row.password_hash || !customer.email_verified_at) return null;
  if (row.locked_until && row.locked_until > new Date().toISOString().replace('T', ' ').slice(0, 19)) return null;
  if (!(await argon2.verify(row.password_hash, password))) {
    const failed = row.failed_logins + 1;
    getDb()
      .prepare('UPDATE customer_accounts SET failed_logins = ?, locked_until = ? WHERE customer_id = ?')
      .run(failed, failed >= MAX_FAILED ? sqlUtc(LOCK_MINUTES) : null, customer.id);
    return null;
  }
  return getDb().transaction(() => {
    const updated = getDb().prepare(`UPDATE customer_accounts
      SET failed_logins = 0, locked_until = NULL, last_login_at = datetime('now')
      WHERE customer_id = ? AND password_hash = ?
        AND (locked_until IS NULL OR locked_until <= datetime('now'))
        AND EXISTS (SELECT 1 FROM customers WHERE id = customer_id
          AND status = 'active' AND email = ? AND email_verified_at IS NOT NULL)`)
      .run(customer.id, row.password_hash, customer.email);
    return updated.changes ? createCustomerSession(customer.id) : null;
  }).immediate();
}

/** Neutral: immer ok, auch wenn das Konto nicht existiert. */
export async function requestPasswordReset(email: string): Promise<{ ok: true; delivered: boolean }> {
  const customer = getCustomerByEmail(email);
  const account = customer
    ? (getDb().prepare('SELECT * FROM customer_accounts WHERE customer_id = ?').get(customer.id) as AuthRow | undefined)
    : undefined;
  if (!customer || customer.status !== 'active') return { ok: true, delivered: true };
  if (!account) {
    // Gastkunde: Mit dem Reset-Link wird gleichzeitig ein Konto eingerichtet.
    getDb()
      .prepare('INSERT INTO customer_accounts (customer_id, password_hash) VALUES (?, ?)')
      .run(customer.id, '');
  }
  const token = issueToken(customer.id, 'reset', customer.email, 60);
  const link = `${config.site.baseUrl.replace(/\/$/, '')}/konto/neu-setzen/?token=${token}`;
  const delivered = await sendCustomerMail({
    to: customer.email,
    subject: 'Passwort zurücksetzen – 3D-MIR',
    text: `Link zum Zurücksetzen (60 Minuten gültig): ${link}`,
    html: `<p>Link zum Zurücksetzen (60 Minuten gültig): <a href="${link}">Passwort neu setzen</a></p>`,
  });
  return { ok: true, delivered };
}

export async function resetPassword(token: string, password: string): Promise<boolean> {
  if (!isStrongPassword(password)) return false;
  const pending = getDb().prepare(`SELECT t.customer_id FROM customer_auth_tokens t
    JOIN customers c ON c.id = t.customer_id
    WHERE t.token_hash = ? AND t.kind = 'reset' AND t.used_at IS NULL
      AND t.expires_at > datetime('now') AND t.payload = c.email AND c.email <> '' AND c.status = 'active'`)
    .get(hashToken(token));
  if (!pending) return false;
  const hash = await argon2.hash(password, ARGON_OPTIONS);
  return getDb().transaction(() => {
    const row = consumeToken(token, 'reset');
    if (!row) return false;
    const customer = getCustomerById(row.customer_id);
    if (customer?.status !== 'active' || !customer.email || customer.email !== row.payload) return false;
    getDb().prepare('UPDATE customer_accounts SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE customer_id = ?')
      .run(hash, row.customer_id);
    touchCustomer(row.customer_id, { is_guest: 0, email_verified_at: sqlUtc(0) });
    revokeCustomerAccess(row.customer_id);
    writeCustomerAudit('system', 'customer.password_reset', { id: row.customer_id });
    return true;
  }).immediate();
}

export async function requestEmailChange(customerId: string, email: string): Promise<boolean> {
  const parsed = z.string().trim().email().max(200).safeParse(email);
  const customer = getCustomerById(customerId);
  if (!parsed.success || customer?.status !== 'active') return false;
  const address = normalizedEmail(parsed.data);
  if (address === customer.email) return true;
  if (!customerEmailAvailable(customerId, address)) return false;
  const token = issueToken(customerId, 'email_change', JSON.stringify({ email: address, previousEmail: customer.email }), 60);
  const link = `${config.site.baseUrl.replace(/\/$/, '')}/konto/bestaetigen/?token=${token}`;
  return sendCustomerMail({
    to: address,
    subject: 'Neue E-Mail-Adresse bestätigen – 3D-MIR',
    text: `Bitte bestätigen Sie die neue E-Mail-Adresse: ${link}`,
    html: `<p>Bitte bestätigen Sie die neue E-Mail-Adresse: <a href="${link}">Bestätigen</a></p>`,
  });
}

function createCustomerSession(customerId: string): string {
  const id = crypto.randomBytes(32).toString('hex');
  getDb()
    .prepare("INSERT INTO customer_sessions (id, customer_id, data, expires_at) VALUES (?, ?, ?, datetime('now', '+8 hours'))")
    .run(id, customerId, JSON.stringify({ csrf: crypto.randomBytes(24).toString('hex') }));
  return id;
}

export function getCustomerSession(id: string | undefined): CustomerSession | null {
  if (!id) return null;
  const row = getDb()
    .prepare(`SELECT s.* FROM customer_sessions s JOIN customers c ON c.id = s.customer_id
      WHERE s.id = ? AND s.expires_at > datetime('now') AND c.status = 'active'`)
    .get(id) as { id: string; customer_id: string; data: string; expires_at: string } | undefined;
  if (!row) return null;
  let data: { csrf?: string } = {};
  try {
    data = JSON.parse(row.data) as { csrf?: string };
  } catch {
    data = {};
  }
  return { id: row.id, customerId: row.customer_id, data, expiresAt: row.expires_at };
}

export function deleteCustomerSession(id: string): void {
  getDb().prepare('DELETE FROM customer_sessions WHERE id = ?').run(id);
}

export function customerCsrf(session: CustomerSession): string {
  return session.data.csrf ?? '';
}

export function verifyCustomerCsrf(session: CustomerSession, token: unknown): boolean {
  if (typeof token !== 'string') return false;
  const expected = Buffer.from(session.data.csrf ?? '');
  const actual = Buffer.from(token);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export { SESSION_TTL_SECONDS };
