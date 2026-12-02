import type { FastifyRequest } from 'fastify';

/**
 * Einfacher CSRF-Schutz für Formulare: Origin/Referer muss zur Anfrage passen.
 * Zusätzlich schützt ein Honeypot-Feld und das Rate-Limit vor Spam.
 */
export function isSameOrigin(request: FastifyRequest): boolean {
  if (!request.host) return false;

  const source = request.headers.origin ?? request.headers.referer;
  if (source) {
    try {
      return new URL(source).origin === new URL(`${request.protocol}://${request.host}`).origin;
    } catch {
      return false;
    }
  }

  // Manche Datenschutz-Einstellungen senden weder Origin noch Referer.
  // Dann greifen Rate-Limit und Honeypot.
  return true;
}

/** Entfernt Steuerzeichen und begrenzt die Länge einer Eingabe. */
export function cleanText(value: unknown, maxLength = 5000): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

/** Maskiert HTML für E-Mail-Templates. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Erzeugt eine kurze, zufällige Referenz (z. B. ANF-8F3K2). */
export function createReference(prefix: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}-${code}`;
}
