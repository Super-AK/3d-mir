import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), '3d-mir-admin-access-'));
process.env.DATA_DIR = dataDir;
process.env.DB_PATH = path.join(dataDir, 'db.sqlite');
process.env.UPLOAD_DIR = path.join(dataDir, 'uploads');
process.env.LOG_DIR = path.join(dataDir, 'logs');
process.env.SESSION_SECRET = 'admin-access-test-session-secret-32';

const { buildApp } = await import('../../src/app.js');
const { closeDb, getDb } = await import('../../src/db/index.js');
const { ADMIN_COOKIE, hashPassword } = await import('../../src/lib/auth.js');
const { ensureCustomer, getCustomerById } = await import('../../src/lib/customers.js');
const { config } = await import('../../src/config.js');
const { getPublicationSettings, savePublicationSettings } = await import('../../src/lib/publication-settings.js');
const { canResetTestData } = await import('../../src/lib/test-data.js');

const customerEmail = 'kundenstamm@example.de';
const password = 'IsoliertesTestPasswort123';
const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' };
let app: Awaited<ReturnType<typeof buildApp>>;
let customerId: string;
let productId: number;
let adminCookie: string;
let supportCookie: string;

async function login(email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/admin/login/',
    headers: formHeaders,
    payload: new URLSearchParams({ email, password }).toString(),
  });
  expect(response.statusCode).toBe(303);
  const cookie = response.cookies.find(({ name }) => name === ADMIN_COOKIE);
  if (!cookie) throw new Error('Das Cookie der Admin-Sitzung fehlt.');
  return `${cookie.name}=${cookie.value}`;
}

beforeAll(async () => {
  app = await buildApp();
  const db = getDb();
  const hash = await hashPassword(password);
  const insertUser = db.prepare('INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)');
  insertUser.run('admin-test@example.de', hash, 'admin');
  insertUser.run('support-test@example.de', hash, 'support');
  ({ id: customerId } = ensureCustomer({ email: customerEmail }).customer);
  db.prepare('UPDATE customers SET first_name = ? WHERE id = ?').run('=Testwert', customerId);
  productId = Number(db.prepare('INSERT INTO products (slug, name) VALUES (?, ?)').run('testprodukt', 'Testprodukt').lastInsertRowid);
  adminCookie = await login('admin-test@example.de');
  supportCookie = await login('support-test@example.de');
});

afterAll(async () => {
  await app?.close();
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('Admin-Berechtigungen', () => {
  it('sperrt den Checkout bei geschlossenem Shop und die Löschung außerhalb der Testinstanz', async () => {
    const publication = getPublicationSettings();
    const isTest = config.isTest;
    const devCheckoutEnabled = config.devCheckoutEnabled;
    try {
      savePublicationSettings({ ...publication, shopStatus: 'PLATZHALTER' });
      for (const method of ['GET', 'POST'] as const) {
        expect((await app.inject({ method, url: '/kasse/' })).statusCode).toBe(503);
      }
      config.devCheckoutEnabled = true;
      for (const method of ['GET', 'POST'] as const) {
        expect((await app.inject({ method, url: '/kasse/' })).headers.location).toBe('/warenkorb/');
      }
      config.devCheckoutEnabled = false;
      expect(canResetTestData()).toBe(true);
      config.isTest = false;
      const response = await app.inject({
        method: 'GET', url: '/admin/testdaten/loeschen/', headers: { cookie: adminCookie },
      });
      expect(response.statusCode).toBe(403);
      expect(canResetTestData()).toBe(false);

      savePublicationSettings({ ...publication, shopStatus: 'AKTIV' });
      expect((await app.inject({ method: 'GET', url: '/kasse/' })).headers.location).toBe('/warenkorb/');
      expect(canResetTestData()).toBe(false);
    } finally {
      config.isTest = isTest;
      config.devCheckoutEnabled = devCheckoutEnabled;
      savePublicationSettings(publication);
    }
  });

  it('erlaubt Admins auf der freigegebenen DEV-Instanz das bestätigte Zurücksetzen bei offenem Shop', async () => {
    const publication = getPublicationSettings();
    const isTest = config.isTest;
    const devTestDataResetEnabled = config.devTestDataResetEnabled;
    const url = '/admin/testdaten/loeschen/';
    const fixtureOrder = 'DEV-TESTDATEN';
    const db = getDb();
    db.prepare(`INSERT INTO orders (order_number, email, first_name, last_name, street, zip, city, country,
      payment_method, shipping_method, total_cents, customer_id)
      VALUES (?, ?, 'Test', 'Kunde', 'Teststraße', '12345', 'Testort', 'DE', 'vorkasse', 'Testversand', 1599, ?)`)
      .run(fixtureOrder, customerEmail, customerId);
    const findOrder = db.prepare('SELECT 1 FROM orders WHERE order_number = ?');

    try {
      config.isTest = false;
      config.devTestDataResetEnabled = true;
      savePublicationSettings({ ...publication, shopStatus: 'AKTIV' });
      const page = await app.inject({ url, headers: { cookie: adminCookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('Endgültig zurücksetzen');
      const csrf = page.body.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1];
      if (!csrf) throw new Error('Das CSRF-Token für Testdaten fehlt.');

      const payload = new URLSearchParams({ _csrf: csrf, confirm: 'LÖSCHEN' }).toString();
      const headers = { ...formHeaders, cookie: adminCookie };
      const support = await app.inject({ url, headers: { cookie: supportCookie } });
      expect(support.statusCode).toBe(403);
      const noCsrf = await app.inject({ method: 'POST', url, headers, payload: 'confirm=L%C3%96SCHEN' });
      expect(noCsrf.statusCode).toBe(403);

      config.devTestDataResetEnabled = false;
      expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(403);
      expect(findOrder.get(fixtureOrder)).toBeDefined();

      config.devTestDataResetEnabled = true;
      const unconfirmed = await app.inject({ method: 'POST', url, headers, payload: new URLSearchParams({ _csrf: csrf }).toString() });
      expect(unconfirmed.headers.location).toMatch(/^\/admin\/testdaten\/loeschen\/\?fehler=/);
      expect(findOrder.get(fixtureOrder)).toBeDefined();

      const reset = await app.inject({ method: 'POST', url, headers, payload });
      expect(reset.headers.location).toMatch(/^\/admin\/testdaten\/\?reset=1/);
      expect(findOrder.get(fixtureOrder)).toBeUndefined();
      expect(getCustomerById(customerId)).toBeDefined();
      expect(db.prepare('SELECT 1 FROM products WHERE id = ?').get(productId)).toBeDefined();
      expect(db.prepare("SELECT 1 FROM audit_log WHERE action = 'testdata.reset'").get()).toBeDefined();
    } finally {
      config.isTest = isTest;
      config.devTestDataResetEnabled = devTestDataResetEnabled;
      savePublicationSettings(publication);
    }
  });

  it('erlaubt Datenexporte nur Admins und bietet den Kundenexport als funktionierenden Link an', async () => {
    const routes = [
      '/admin/kunden/export/',
      '/admin/produkte/export/',
      '/admin/produkte/csv/export/',
      `/admin/produkte/${productId}/export/`,
      `/admin/produkte/${productId}/csv/export/`,
    ];

    for (const url of routes) {
      for (const method of ['GET', 'HEAD'] as const) {
        const blocked = await app.inject({ method, url, headers: { cookie: supportCookie } });
        expect(blocked.statusCode).toBe(403);
        expect(blocked.headers['content-disposition']).toBeUndefined();
      }

      const allowed = await app.inject({ method: 'GET', url, headers: { cookie: adminCookie } });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['content-disposition']).toContain('attachment;');
      expect(allowed.body).toContain(url === routes[0] ? customerEmail : 'Testprodukt');
      if (url === routes[0]) {
        expect(allowed.body).toContain(`"'=Testwert"`);
        expect(allowed.headers['cache-control']).toBe('no-store');
      }
    }

    const anonymous = await app.inject({ method: 'GET', url: '/admin/kunden/export/' });
    expect(anonymous.statusCode).toBe(303);
    expect(anonymous.headers.location).toMatch(/^\/admin\/login\//);
    const adminPage = await app.inject({ method: 'GET', url: '/admin/kunden/', headers: { cookie: adminCookie } });
    expect(adminPage.body).toContain('href="/admin/kunden/export/"');
  });

  it('erhält Standardwerte beim JSON-Import und lehnt Dateien über dem Artikellimit ab', async () => {
    const url = '/admin/produkte/import/';
    const page = await app.inject({ url, headers: { cookie: adminCookie } });
    const csrf = page.body.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1];
    if (!csrf) throw new Error('Das CSRF-Token für den Produktimport fehlt.');

    async function importProducts(products: { name: string }[]) {
      const form = new FormData();
      form.set('_csrf', csrf!);
      form.set('file', new Blob([JSON.stringify({ format: '3d-mir-products', products })], {
        type: 'application/json',
      }), 'produkte.json');
      const upload = new Request(`http://localhost${url}`, { method: 'POST', body: form });
      const contentType = upload.headers.get('content-type');
      if (!contentType) throw new Error('Der Multipart-Inhaltstyp fehlt.');

      const result = await app.inject({
        method: 'POST', url, headers: { cookie: adminCookie, 'content-type': contentType },
        payload: Buffer.from(await upload.arrayBuffer()),
      });
      expect(result.statusCode).toBe(303);
      return new URL(result.headers.location!, 'http://localhost').searchParams;
    }

    const name = 'JSON-Import mit Standardwerten';
    const accepted = await importProducts([{ name }]);
    expect(accepted.has('fehler')).toBe(false);
    expect(getDb().prepare('SELECT active, material FROM products WHERE name = ?').get(name))
      .toEqual({ active: 1, material: 'PLA' });

    const oversized = Array.from({ length: 201 }, (_, index) => ({ name: `Zusatzartikel ${index + 1}` }));
    const rejected = await importProducts(oversized);
    expect(rejected.get('fehler')).toContain('products:');
    expect(getDb().prepare('SELECT 1 FROM products WHERE name = ?').get(oversized[0]?.name)).toBeUndefined();
  });

  it('öffnet die Testkasse nur mit einer befristeten Admin-Freigabe', async () => {
    const publication = getPublicationSettings();
    savePublicationSettings({ ...publication, shopStatus: 'PLATZHALTER' });
    try {
      const url = '/admin/veroeffentlichung/testkasse/';
      const page = await app.inject({ url: '/admin/veroeffentlichung/', headers: { cookie: adminCookie } });
      const csrf = page.body.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1];
      expect(page.body).toContain('Testkasse öffnen');
      if (!csrf) throw new Error('Das CSRF-Token der Admin-Sitzung fehlt.');

      const payload = new URLSearchParams({ _csrf: csrf }).toString();
      const blocked = await app.inject({ method: 'POST', url, headers: { ...formHeaders, cookie: supportCookie }, payload });
      expect(blocked.statusCode).toBe(403);
      const active = await app.inject({ method: 'POST', url, headers: { ...formHeaders, cookie: adminCookie }, payload });
      expect(active.headers.location).toBe('/shop/');
      const preview = active.cookies.find(({ name }) => name === 'mir3d_checkout_preview');
      if (!preview) throw new Error('Das Cookie für die Testkasse fehlt.');
      expect(preview.maxAge).toBe(1800);

      for (const method of ['GET', 'POST'] as const) {
        expect((await app.inject({ method, url: '/kasse/' })).statusCode).toBe(503);
        const allowed = await app.inject({ method, url: '/kasse/', headers: { cookie: `${preview.name}=${preview.value}` } });
        expect(allowed.headers.location).toBe('/warenkorb/');
      }
      getDb().prepare(`UPDATE sessions SET data = json_set(data, '$.checkoutPreviewUntil', 0)
        WHERE json_extract(data, '$.checkoutPreviewHash') IS NOT NULL`).run();
      const expired = await app.inject({ url: '/kasse/', headers: { cookie: `${preview.name}=${preview.value}` } });
      expect(expired.statusCode).toBe(503);
    } finally {
      savePublicationSettings(publication);
    }
  });

  it('verlangt ein gültiges CSRF-Token für Änderungen durch Admins', async () => {
    const url = `/admin/kunden/${customerId}/status/`;
    const page = await app.inject({ url: '/admin/kunden/', headers: { cookie: adminCookie } });
    const csrf = page.body.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1];
    if (!csrf) throw new Error('Das CSRF-Token der Admin-Sitzung fehlt.');

    for (const [contentType, payload] of [
      ['multipart/form-data; boundary=Testgrenze', '--Testgrenze--\r\n'],
      [formHeaders['content-type'], new URLSearchParams({ status: 'blocked', _csrf: 'ä'.repeat(csrf.length) }).toString()],
    ]) {
      const response = await app.inject({
        method: 'POST', url, headers: { cookie: adminCookie, 'content-type': contentType }, payload,
      });
      expect(response.statusCode).toBe(403);
    }
    expect(getCustomerById(customerId)?.status).toBe('active');
  });

  it('erlaubt Support das Speichern von Kundennotizen und das Abmelden mit CSRF-Schutz', async () => {
    const customerPath = `/admin/kunden/${customerId}/`;
    const page = await app.inject({ method: 'GET', url: customerPath, headers: { cookie: supportCookie } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(`action="${customerPath}notiz/"`);
    const csrf = page.body.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1];
    if (!csrf) throw new Error('Das CSRF-Token der Support-Sitzung fehlt.');

    const headers = { ...formHeaders, cookie: supportCookie };
    const withoutCsrf = await app.inject({
      method: 'POST',
      url: `${customerPath}notiz/`,
      headers,
      payload: 'adminNote=Ohne+Token',
    });
    expect(withoutCsrf.statusCode).toBe(403);

    for (const url of [`${customerPath}notiz/`, '/admin/logout/']) {
      const multipart = await app.inject({
        method: 'POST',
        url,
        headers: { cookie: supportCookie, 'content-type': 'multipart/form-data; boundary=Testgrenze' },
        payload: '--Testgrenze--\r\n',
      });
      expect(multipart.statusCode).toBe(403);
    }

    const adminNote = 'Interne Notiz vom Support';
    const saved = await app.inject({
      method: 'POST',
      url: `${customerPath}notiz/`,
      headers,
      payload: new URLSearchParams({ _csrf: csrf, adminNote }).toString(),
    });
    expect(saved.statusCode).toBe(303);
    expect(getCustomerById(customerId)?.admin_note).toBe(adminNote);

    for (const url of [`${customerPath}status/`, '/admin/api/export/']) {
      const blocked = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: new URLSearchParams({ _csrf: csrf }).toString(),
      });
      expect(blocked.statusCode).toBe(403);
    }

    const logout = await app.inject({
      method: 'POST',
      url: '/admin/logout/',
      headers,
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    expect(logout.statusCode).toBe(303);
    expect(logout.headers.location).toBe('/admin/login/?abgemeldet=1');
    const afterLogout = await app.inject({ method: 'GET', url: customerPath, headers: { cookie: supportCookie } });
    expect(afterLogout.statusCode).toBe(303);
    expect(afterLogout.headers.location).toMatch(/^\/admin\/login\//);
  });
});
