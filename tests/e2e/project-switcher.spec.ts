import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * The project picker in the top bar: one selection for every project-scoped page, kept in `?project=` and
 * remembered in the browser. Specs run alphabetically with one worker; onboarding.spec.ts must run first.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

test('one project selection across pages, from the top bar', async ({ page }) => {
  const request = page.request;
  // Own address: the login limit per address and account is shared by every spec that signs in as EMAIL.
  const auth = await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.39' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const tag = randomUUID().slice(0, 6);
  const made: { id: string; name: string; message: string }[] = [];
  for (const name of [`Alpha ${tag}`, `Bravo ${tag}`]) {
    const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name } })).json()).data;
    const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'srv', type: 'SERVER_INGEST', projectId: project.id } })).json();
    const message = `hello from ${name}`;
    const res = await request.post('/api/v1/ingest/logs', {
      headers: { authorization: `Bearer ${key.token}` },
      data: { events: [{ event_type: 'LOG', event_id: randomUUID(), timestamp: new Date().toISOString(), severity: 'INFO', service: 'web', data: { message } }] },
    });
    expect(res.status()).toBe(202);
    made.push({ id: project.id, name, message });
  }
  const [alpha, bravo] = made as [(typeof made)[number], (typeof made)[number]];
  const picker = page.getByTestId('project-switcher');

  // A shared link picks the project.
  await expect(async () => {
    await page.goto(`/logs?project=${alpha.id}`);
    await expect(page.getByText(alpha.message)).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(picker).toContainText(alpha.name);
  await expect(page.getByRole('combobox', { name: 'Project' })).toHaveCount(0); // no picker inside the page any more

  // Picking another project in the top bar reloads the page's data.
  await picker.click();
  await page.getByRole('menuitem', { name: bravo.name }).click();
  await expect(picker).toContainText(bravo.name);
  await expect(page).toHaveURL(new RegExp(`project=${bravo.id}`));
  await expect(page.getByText(bravo.message)).toBeVisible();
  await expect(page.getByText(alpha.message)).toHaveCount(0);
  await page.screenshot({ path: 'test-results/project-switcher.png' });

  // The choice follows to other pages, and is remembered without a link.
  await page.getByRole('link', { name: 'Infrastructure' }).click();
  await expect(page).toHaveURL(new RegExp(`/infrastructure\\?project=${bravo.id}`));
  await expect(picker).toContainText(bravo.name);
  await page.goto('/issues');
  await expect(picker).toContainText(bravo.name);
  await expect(page).toHaveURL(new RegExp(`project=${bravo.id}`));

  // Pages that are not about one project have no picker.
  await page.getByRole('link', { name: 'Overview' }).click();
  await expect(picker).toHaveCount(0);
});
