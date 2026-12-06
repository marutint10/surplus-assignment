import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const api = process.env.TEST_API_URL ?? 'http://127.0.0.1:3000';

async function submit(request: APIRequestContext, eventId: string, simulate = 'ok') {
  const response = await request.post(api + '/webhooks', {
    data: { eventId, type: 'order.created', data: { orderId: 'order-' + eventId, simulate } },
  });
  expect(response.status()).toBe(202);
}

test('shows loading, paginates and filters real events, and opens accessible details', async ({
  page,
  request,
}) => {
  const batch = 'dashboard-' + randomUUID().slice(0, 8);
  const ids = Array.from({ length: 11 }, (_, index) => batch + '-' + index);
  await Promise.all(ids.map((id) => submit(request, id)));
  await expect
    .poll(
      async () => {
        const response = await request.get(api + '/webhooks/' + ids[10]);
        return (await response.json()).status;
      },
      { timeout: 15000 },
    )
    .toBe('completed');

  const firstListing = Promise.withResolvers<void>();
  await page.route(
    /\/api\/webhooks\?/,
    async (route) => {
      await firstListing.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('Loading events…');
  firstListing.resolve();
  await page.getByRole('combobox', { name: 'Status' }).selectOption('completed');
  await expect(page.getByRole('row')).toHaveCount(11);
  await expect(page.getByRole('row').filter({ hasText: batch }).first()).toBeVisible();
  const firstEvent = await page.getByRole('row').nth(1).getByRole('button').innerText();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByText('Page 2')).toBeVisible();
  await expect(page.getByRole('button', { name: firstEvent, exact: true })).toHaveCount(0);
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await page.getByRole('button', { name: 'Previous' }).click();
  const opener = page.getByRole('button', { name: firstEvent, exact: true });
  await opener.click();
  const detail = page.getByRole('dialog', { name: 'Event details' });
  await expect(detail.getByText('Attempt 1', { exact: true })).toBeVisible();
  await expect(detail.getByText(/worker-[12]/)).toBeVisible();
  await expect(detail.getByText(/^succeeded$/i)).toBeVisible();
  await expect(detail.getByText('order-' + firstEvent, { exact: true })).toBeVisible();
  await expect(detail.locator('pre')).toContainText(firstEvent);
  await page.keyboard.press('Escape');
  await expect(detail).not.toBeVisible();
  await expect(opener).toBeFocused();

  await page.getByRole('combobox', { name: 'Status' }).selectOption('pending');
  await expect(page.getByText('No events match this status.')).toBeVisible();
  await expect(page.getByText('Page 1')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled();
});

test('polls slow and temporarily failing events through completion on a narrow viewport', async ({
  page,
  request,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const slow = 'slow / café ' + randomUUID().slice(0, 8) + ' ';
  const temporary = 'temporary-' + randomUUID().slice(0, 8);
  await submit(request, slow, 'slow:8');
  await submit(request, temporary, 'fail_then_succeed:1');
  await page.goto('/');
  const openSlow = page.getByRole('button', { name: slow, exact: true });
  const slowRow = page.getByRole('row').filter({ has: openSlow });
  await expect(slowRow.getByText('Processing', { exact: true })).toBeVisible({ timeout: 12000 });
  await openSlow.click();
  const detail = page.getByRole('dialog');
  await expect(detail.getByText(/^running$/i)).toBeVisible();
  await expect(detail.getByText(/^succeeded$/i)).toBeVisible({ timeout: 18000 });
  await expect(detail.getByText('Completed', { exact: true }).first()).toBeVisible();
  await expect(detail.locator('pre')).toContainText(slow);
  await page.screenshot({ path: testInfo.outputPath('mobile-details.png') });
  await detail.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: temporary, exact: true }).click();
  await expect(detail.getByText('Attempt 2', { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(detail.getByText(/^failed$/i)).toBeVisible();
  await expect(detail.getByText(/^succeeded$/i)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('handles a real stale retry then retries a permanently failed event with a fresh count', async ({
  page,
  request,
}, testInfo) => {
  const id = 'permanent-' + randomUUID().slice(0, 8);
  await submit(request, id, 'always_fail');
  await expect
    .poll(
      async () => {
        const response = await request.get(api + '/webhooks/' + id);
        return (await response.json()).status;
      },
      { timeout: 40000 },
    )
    .toBe('failed');
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Status' }).selectOption('failed');
  await page.getByRole('button', { name: id, exact: true }).click();
  const detail = page.getByRole('dialog');
  const retry = detail.getByRole('button', { name: 'Retry event' });
  await expect(retry).toBeEnabled();
  await expect(detail.getByText('No processed order.')).toBeVisible();
  const backendDetail = await request.get(api + '/webhooks/' + id);
  const initialCount: number = (await backendDetail.json()).attemptCount;
  let competingStatus: number | undefined;
  await page.route(
    '**/api/webhooks/' + id + '/retry',
    async (route) => {
      competingStatus = (
        await request.post(api + '/webhooks/' + id + '/retry', {
          data: { expectedAttemptCount: initialCount },
        })
      ).status();
      await route.continue();
    },
    { times: 1 },
  );
  const stale = page.waitForResponse('**/api/webhooks/' + id + '/retry');
  await retry.click();
  expect((await stale).status()).toBe(409);
  expect(competingStatus).toBe(202);
  await expect(detail.getByRole('alert')).toContainText(
    'This event changed before the retry was accepted.',
  );
  await expect(detail.getByText('Attempt ' + (initialCount + 1), { exact: true })).toBeVisible({
    timeout: 15000,
  });
  await expect(retry).toBeEnabled({ timeout: 40000 });
  const fresh = page.waitForResponse('**/api/webhooks/' + id + '/retry');
  await retry.click();
  const accepted = await fresh;
  expect(accepted.status()).toBe(202);
  expect(accepted.request().postDataJSON()).toEqual({ expectedAttemptCount: initialCount * 2 });
  await expect(detail.getByText('Retry requested.')).toBeVisible();
  await detail.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('combobox', { name: 'Status' }).selectOption('');
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('desktop-events.png') });
});

test('reloads the dashboard and fetches events after an API error', async ({ page }) => {
  await page.route(/\/api\/webhooks\?/, (route) => route.abort('failed'), { times: 1 });
  await page.goto('/');
  const alert = page.getByRole('region', { name: 'Received events' }).getByRole('alert');
  await expect(alert).toContainText('Could not connect to the webhook API.');
  await Promise.all([
    page.waitForEvent('request', {
      predicate: (request) =>
        request.isNavigationRequest() && request.resourceType() === 'document',
      timeout: 5000,
    }),
    page.getByRole('button', { name: 'Refresh', exact: true }).click(),
  ]);
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole('table').or(page.getByText('No events received.'))).toBeVisible();
});
