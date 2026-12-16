import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { expect, test, type Page } from '@playwright/test';
import { newEquipment, owner } from './helpers.js';

// D-109 camera fix (owner's phone test, 16 Dec 2026: no live picture on the scan screen): the scan screen plays the
// camera and reads a QR label from it. The browser's fake camera shows a video file; the test writes into it the QR
// code of a new item's label (its D-91 link) just before the camera starts.
const video = path.join(mkdtempSync(path.join(tmpdir(), 'qr-cam-')), 'label.y4m');
writeFileSync(video, '');

// A still picture of the QR code as a YUV4MPEG2 video (what Chromium's fake camera plays): black on white, centred.
function writeLabel(text: string | null) {
  const qr = QRCode.create(text ?? 'x', { errorCorrectionLevel: 'M' });
  const n = text === null ? 0 : qr.modules.size;
  const W = 640;
  const H = 480;
  const cell = Math.floor((H - 80) / (Math.max(n, 1) + 8));
  const x0 = Math.floor((W - cell * n) / 2);
  const y0 = Math.floor((H - cell * n) / 2);
  const y = Buffer.alloc(W * H, 255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.modules.get(r, c)) continue;
    for (let dy = 0; dy < cell; dy++) y.fill(0, (y0 + r * cell + dy) * W + x0 + c * cell, (y0 + r * cell + dy) * W + x0 + (c + 1) * cell);
  }
  const uv = Buffer.alloc((W / 2) * (H / 2), 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, uv, uv]);
  writeFileSync(video, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), frame, frame]));
}

test.use({
  viewport: { width: 390, height: 844 },
  permissions: ['camera', 'microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${video}`] },
});

async function signInToEntries(page: Page, username: string) {
  await page.goto(`/login?login_hint=${username}&next=${encodeURIComponent('/entries')}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Make an entry');
}

test('D-109: the scan screen shows the live camera and opens the item whose QR label it sees', async ({ page }) => {
  const { id, code } = await newEquipment();
  const db = owner();
  const [row] = await db<{ qr_token: string }[]>`select qr_token from equipment where id = ${id}`;
  await db.end();
  writeLabel(`https://lead.example.test/e/${row!.qr_token}`);

  await signInToEntries(page, 'op1');
  // Items without labels: the other way is said under the scan button.
  await expect(page.getByText('No label, or the camera does not work?')).toBeVisible();
  await page.getByRole('button', { name: 'Scan QR label' }).click();
  // The picture plays (no grey poster, no tap needed) and the label is read from it.
  await expect(page.getByRole('heading', { level: 1 })).toContainText(code, { timeout: 15000 });
});

test('D-109: from the scan screen the list is one tap away, with the search box ready', async ({ page }) => {
  await signInToEntries(page, 'op1');
  await page.getByRole('button', { name: 'Scan QR label' }).click();
  const scan = page.getByRole('dialog', { name: 'Scan the QR label' });
  await expect(scan.getByRole('button', { name: 'Search or pick the item from the list' })).toBeVisible();
  await expect(scan.getByText('Take a photo of the label instead')).toBeVisible();
  await scan.getByRole('button', { name: 'Search or pick the item from the list' }).click();
  await expect(scan).toHaveCount(0);
  await expect(page.getByLabel('Search by ID, name or room')).toBeFocused();
});

test('D-109: the camera is asked for once; once it runs, nothing says "not allowed", and a stopped camera says so', async ({ page }) => {
  // Owner's phone test (1.0.3 app): the picture showed for a second, then "The camera is not allowed" came back.
  await page.addInitScript(() => {
    const w = window as unknown as { cameraCalls: number };
    w.cameraCalls = 0;
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => { w.cameraCalls += 1; return real(c); };
  });
  writeLabel(null);
  await signInToEntries(page, 'op1');
  await page.getByRole('button', { name: 'Scan QR label' }).click();
  const scan = page.getByRole('dialog', { name: 'Scan the QR label' });
  await expect(scan.getByText('Hold the item\'s QR label inside the frame.')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(2500);
  await expect(scan.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { cameraCalls: number }).cameraCalls)).toBe(1);
  // The phone stops the camera (another app takes it, the screen turns off): said as it is, with the list.
  await page.evaluate(() => ((document.querySelector('.scanner video') as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0]!.dispatchEvent(new Event('ended')));
  await expect(scan.getByRole('alert')).toContainText('The camera stopped (ended)');
  await expect(scan.getByRole('alert')).not.toContainText('not allowed');
  expect(await page.evaluate(() => (window as unknown as { cameraCalls: number }).cameraCalls)).toBe(1);
});

test('D-109: a refused camera says "not allowed" with the browser\'s own error name, and offers the list', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await signInToEntries(page, 'op1');
  await page.getByRole('button', { name: 'Scan QR label' }).click();
  const scan = page.getByRole('dialog', { name: 'Scan the QR label' });
  await expect(scan.getByRole('alert')).toContainText('The camera is not allowed (NotAllowedError)');
  await expect(scan.getByRole('button', { name: 'Search or pick the item from the list' })).toBeVisible();
});
