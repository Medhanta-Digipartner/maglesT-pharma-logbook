import { expect, test, type Page } from '@playwright/test';
import { cleanVerified, logOut, newEquipment, sign } from './helpers.js';

// The sign-in the Entries page starts (next=/entries) comes back to it.
async function signInToEntries(page: Page, username: string) {
  await page.goto(`/login?login_hint=${username}&next=${encodeURIComponent('/entries')}`);
  await expect(page).toHaveURL(/\/entries$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Make an entry');
}

// D-109: the phone Entries screen (/entries) at phone size: find the item, record only what the role records with the
// Logbook's own entry form and e-signature, then a second person verifies it from the same screen.
test.use({ viewport: { width: 390, height: 844 } });

test('D-109: on /entries an operator records a cleaning, a supervisor verifies it, then a use is recorded and ended', async ({ page }) => {
  const { id, code } = await newEquipment();
  await cleanVerified(id);

  // Signed out, the page offers the sign-in that comes back to /entries.
  await page.goto('/entries');
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fentries');

  await signInToEntries(page, 'op1');
  await expect(page.getByRole('button', { name: 'Scan QR label' })).toBeVisible();
  // Nothing else of the full Logbook: no menu.
  await expect(page.getByRole('button', { name: 'Menu' })).toHaveCount(0);
  await page.getByLabel('Search by ID, name or room').fill(code);
  await page.getByRole('button', { name: new RegExp(`^${code} `) }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(code);
  await expect(page.getByLabel('Before use')).toBeVisible();
  const newEntry = page.getByRole('region', { name: 'New entry' });
  await expect(newEntry.getByRole('button', { name: 'Cleaning' })).toBeVisible();
  // An operator does not record calibrations; a change over stays in the full Logbook.
  await expect(newEntry.getByRole('button', { name: 'Calibration' })).toHaveCount(0);
  await expect(newEntry.getByRole('button', { name: 'Change over' })).toHaveCount(0);

  await newEntry.getByRole('button', { name: 'Cleaning' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Cleaning type').selectOption('batch_to_batch');
  await sign(form, 'op1', 'Sign and save');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved');
  await expect(page.getByRole('status')).toContainText(`Cleaning on ${code}`);
  await logOut(page);

  // The supervisor sees it waiting on the first screen and verifies it with the sign dialog.
  await signInToEntries(page, 'sup1');
  const waiting = page.getByRole('region', { name: 'Waiting for your verification' });
  await waiting.getByRole('button', { name: new RegExp(`^${code} · Equipment cleaning`) }).click();
  await page.getByRole('button', { name: /^Verify: Equipment cleaning/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading')).toHaveText('Sign: Verified');
  await sign(dialog, 'sup1');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved');
  await expect(page.getByRole('status')).toContainText(`Verified: Equipment cleaning on ${code}`);

  // Back to the item: it is clean, so a use is recorded and then ended.
  await page.getByRole('button', { name: 'Back to this item' }).click();
  await page.getByRole('region', { name: 'New entry' }).getByRole('button', { name: 'Operation (use)' }).click();
  await form.getByLabel('Product').selectOption({ label: 'P1 · Paracetamol 500 mg' });
  await form.getByLabel('Batch number').fill('B-PHONE-1');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved');
  await page.getByRole('button', { name: 'Back to this item' }).click();
  await page.getByRole('button', { name: /^End use · batch B-PHONE-1/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'End use' }).click();
  await expect(page.getByRole('status')).toContainText(`Use ended · batch B-PHONE-1 on ${code}`);
});
