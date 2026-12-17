import { expect, test } from '@playwright/test';
import { apiAs, logIn, logOut, newEquipment, openLogbook, post, sign, newEntry, entryCard } from './helpers.js';


test('LB-17: a correction keeps the original readable, with the reason and a signature', async ({ page }) => {
  const { code } = await newEquipment();
  await logIn(page, 'op1');
  await openLogbook(page, code);
  await newEntry(page, 'Others (general log)');
  const form = page.getByRole('dialog');
  await form.getByLabel('Notes').fill('Gauge reads 2.4 bar');
  await form.getByRole('button', { name: 'Save' }).click();
  const row = entryCard(page, 'General equipment log');
  await expect(row).toContainText('Gauge reads 2.4 bar');

  await row.getByRole('button', { name: 'Correct' }).click();
  await form.getByLabel('Notes').fill('Gauge reads 4.2 bar');
  await form.getByLabel('Reason for correction').fill('Digits swapped');
  await sign(form, 'op1', 'Sign and save');
  await expect(row).toContainText('Gauge reads 4.2 bar');
  await expect(row).toContainText('Corrected (version 2): Digits swapped');
  await expect(row).toContainText('Corrected: OP1');

  await row.getByRole('button', { name: 'History' }).click();
  const history = page.getByRole('dialog');
  await expect(history.locator('.version').filter({ hasText: 'Version 1' })).toContainText('Gauge reads 2.4 bar');
  await expect(history.locator('.version').filter({ hasText: 'Version 2' })).toContainText('reason: Digits swapped');
});

test('LB-04: an entry for an activity more than 30 minutes ago needs a reason and is marked late', async ({ page }) => {
  const { code } = await newEquipment();
  await logIn(page, 'op1');
  await openLogbook(page, code);
  await newEntry(page, 'Others (general log)');
  const form = page.getByRole('dialog');
  // A datetime-local value two hours ago, in the browser's own time zone.
  const twoHoursAgo = await page.evaluate(() => {
    const d = new Date(Date.now() - 120 * 60_000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await form.getByLabel('Date and time').fill(twoHoursAgo);
  await form.getByLabel('Notes').fill('Noise from the gearbox');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.locator('.error')).toContainText('This is a late entry: give the reason below.');
  await form.getByLabel('Reason for late entry').fill('Transcribed from paper form 17');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toHaveCount(0);
  const row = entryCard(page, 'Noise from the gearbox');
  // D-113: the reason shows in the hover help of the "Late entry" mark.
  await row.getByText('Late entry').hover();
  await expect(page.getByRole('tooltip')).toContainText('Transcribed from paper form 17');
  await expect(row.getByText('Late entry')).toHaveAttribute('aria-describedby', /help/);
});

test('S11: buttons follow the server rules: QA records and corrects nothing; only the author or a supervisor corrects', async ({ page }) => {
  const { id, code } = await newEquipment();
  const op1 = await apiAs('op1');
  await post(op1, `/api/equipment/${id}/entries`, { logbookType: 'general_log', activityStart: new Date().toISOString(), data: { notes: 'Entry by OP1' } });
  await op1.dispose();
  const row = entryCard(page, 'Entry by OP1');

  await logIn(page, 'qa1');
  await openLogbook(page, code);
  await expect(row).toBeVisible();
  await expect(page.getByRole('button', { name: /^\+ / })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Correct' })).toHaveCount(0);
  await logOut(page);

  // Engineering may record a general log, but may not correct someone else's entry.
  await logIn(page, 'eng1');
  await openLogbook(page, code);
  await expect(page.getByLabel('Activity').locator('option', { hasText: 'Others (general log)' })).toHaveCount(1);
  await expect(page.getByLabel('Activity').locator('option', { hasText: 'Operation (use)' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Correct' })).toHaveCount(0);
  await logOut(page);

  await logIn(page, 'sup1');
  await openLogbook(page, code);
  await expect(row.getByRole('button', { name: 'Correct' })).toBeVisible();
  await logOut(page);

  // The author may correct; saving waits for a reason.
  await logIn(page, 'op1');
  await openLogbook(page, code);
  await row.getByRole('button', { name: 'Correct' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Notes').fill('Entry by OP1, corrected');
  await expect(form.getByRole('button', { name: 'Sign and save' })).toBeDisabled();
  await form.getByLabel('Reason for correction').fill('Wording');
  await sign(form, 'op1', 'Sign and save');
  await expect(row).toContainText('Corrected (version 2): Wording');
});
