// Added in the leojru/redcolumn fork. A page strip short of room (split view) folds other controls
// before First page and Last page.
import { expect, test } from '../support/app.ts';

test.use({ toolbar: 'classic', classicLayout: true });

test('first and last page stay on the strip in split view', async ({ app }) => {
  await app.page.setViewportSize({ width: 1100, height: 700 });
  await app.open('plan.pdf');
  const bar = app.page.locator('.statusbar.classic');
  await bar.locator('[data-status-command="view.split"]').click();
  await expect.poll(async () => (await app.command('view.split')).checked).toBe(true);
  await app.page.setViewportSize({ width: 560, height: 700 });
  // Something else gave way for them.
  await expect(bar.locator('.pagenav-more')).toBeVisible();
  for (const name of ['First page', 'Last page']) await expect(bar.locator(`.pagenav-center button[title="${name}"]`)).toBeVisible();
});
