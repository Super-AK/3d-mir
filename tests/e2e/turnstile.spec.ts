import { expect, test } from '@playwright/test';

test('Warenkorb wartet auf Turnstile und sendet genau ein Token', async ({ page }) => {
  test.skip(process.env.E2E_TURNSTILE !== '1', 'Erfordert eine isolierte Instanz mit Turnstile-Testschlüsseln.');

  let releaseScript = () => {};
  const scriptGate = new Promise<void>((resolve) => { releaseScript = resolve; });
  await page.route(/https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/, async (route) => {
    await scriptGate;
    await route.continue();
  });

  try {
    await page.goto('/shop/recycling-box-batterien/', { waitUntil: 'domcontentloaded' });
    if (await page.locator('#variantId').count()) await page.selectOption('#variantId', { index: 1 });
    if (await page.locator('#color').count()) await page.selectOption('#color', { index: 1 });
    const form = page.locator('form[action="/warenkorb/hinzufuegen/"]');
    const addToCart = form.getByRole('button', { name: 'In den Warenkorb' });

    await addToCart.click();
    await expect(form.locator('[data-turnstile-status]')).toContainText('Bot-Prüfung läuft noch');
    releaseScript();
    await expect(form.locator('input[name="cf-turnstile-response"]')).toHaveCount(1);
    await expect(form.locator('[data-turnstile-token]')).not.toHaveValue('', { timeout: 20_000 });

    const submitted = page.waitForRequest((request) => request.method() === 'POST' &&
      new URL(request.url()).pathname === '/warenkorb/hinzufuegen/');
    await addToCart.click();
    const request = await submitted;
    expect(new URLSearchParams(request.postData() ?? '').getAll('cf-turnstile-response')).toHaveLength(1);
    await expect(page).toHaveURL(/\/warenkorb\/$/);
    await expect(page.locator('.cart-item')).toHaveCount(1);
  } finally {
    releaseScript();
  }
});
