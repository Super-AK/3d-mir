import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { sendMail } from './mailer.js';
import { getLogger } from './logger.js';

type NewsletterRow = {
  id: number;
  email: string;
  token_hash: string;
  consent_at: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
};

function normalized(email: string): string {
  return email.trim().toLowerCase();
}

function hash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Double-Opt-in: Anmeldung ist erst nach Bestätigung wirksam. */
export async function subscribeNewsletter(email: string): Promise<string | null> {
  const address = normalized(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address) || address.length > 200) return null;
  const token = crypto.randomBytes(32).toString('hex');
  const digest = hash(token);
  const saved = getDb()
    .prepare(
      `INSERT INTO newsletter_subscriptions (email, token_hash) VALUES (?, ?)
       ON CONFLICT(email) DO UPDATE SET token_hash = excluded.token_hash,
         confirmation_used = 0
       WHERE newsletter_subscriptions.confirmed_at IS NULL
          OR newsletter_subscriptions.unsubscribed_at IS NOT NULL`,
    )
    .run(address, digest);
  if (!saved.changes) return null;
  getDb().prepare('INSERT OR IGNORE INTO newsletter_unsubscribe_tokens (token_hash, email) VALUES (?, ?)')
    .run(digest, address);
  const base = config.site.baseUrl.replace(/\/$/, '');
  const confirm = `${base}/newsletter/bestaetigen/?token=${token}`;
  const unsubscribe = `${base}/newsletter/abmelden/?token=${token}`;
  try {
    const result = await sendMail({
      to: address,
      copyToOperator: false,
      subject: 'Newsletter bestätigen – 3D-MIR',
      text: `Bitte bestätigen Sie Ihre Anmeldung: ${confirm}\nAbmelden: ${unsubscribe}`,
      html: `<p>Bitte bestätigen Sie Ihre Anmeldung: <a href="${confirm}">Bestätigen</a></p><p>Jederzeit abmelden: <a href="${unsubscribe}">Abmelden</a></p>`,
    });
    if (!result.delivered && !result.savedTo) {
      getLogger().error({ subject: 'Newsletter bestätigen' }, 'Newsletter-Mail nicht zugestellt');
    }
  } catch (error) {
    getLogger().error(
      { subject: 'Newsletter bestätigen', err: error instanceof Error ? error.message : 'unbekannter Fehler' },
      'Newsletter-Mail fehlgeschlagen',
    );
  }
  return token;
}

export function confirmNewsletter(token: string): boolean {
  const result = getDb().prepare(`UPDATE newsletter_subscriptions
    SET confirmed_at = datetime('now'), consent_at = datetime('now'), unsubscribed_at = NULL, confirmation_used = 1
    WHERE token_hash = ? AND confirmation_used = 0`).run(hash(token));
  return result.changes === 1;
}

export function unsubscribeNewsletter(token: string): boolean {
  const digest = hash(token);
  const row = getDb()
    .prepare('SELECT * FROM newsletter_subscriptions WHERE token_hash = ?')
    .get(digest) as NewsletterRow | undefined;
  if (row) {
    getDb()
      .prepare("UPDATE newsletter_subscriptions SET unsubscribed_at = datetime('now'), confirmation_used = 1 WHERE id = ?")
      .run(row.id);
    return true;
  }
  // Abmeldelinks aus Kampagnen liegen in einer eigenen Tabelle.
  const campaignLink = getDb()
    .prepare('SELECT email FROM newsletter_unsubscribe_tokens WHERE token_hash = ?')
    .get(digest) as { email: string } | undefined;
  if (!campaignLink) return false;
  getDb()
    .prepare("UPDATE newsletter_subscriptions SET unsubscribed_at = datetime('now'), confirmation_used = 1 WHERE email = ?")
    .run(campaignLink.email);
  return true;
}

export function isNewsletterSubscriber(email: string): boolean {
  const row = getDb()
    .prepare('SELECT confirmed_at, unsubscribed_at FROM newsletter_subscriptions WHERE email = ?')
    .get(normalized(email)) as { confirmed_at: string | null; unsubscribed_at: string | null } | undefined;
  return Boolean(row?.confirmed_at && !row.unsubscribed_at);
}
