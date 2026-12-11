import {test as base, expect} from '@playwright/test';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startServer} from '../server.js';

const test = base.extend({
  address: async ({}, use) => {
    const workspace = mkdtempSync(join(tmpdir(), 'gategrain-browser-'));
    const server = startServer({workspace, port: 0, clock: () => '2026-06-20T20:22:00.000Z'});
    try {
      await once(server, 'listening');
      await use(`http://127.0.0.1:${server.address().port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(workspace, {recursive: true, force: true});
    }
  },
});

async function exercise(page, address) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(address);
  await page.getByRole('button', {name: 'Load practice receipts'}).click();
  await expect(page.getByText('Live · 14 receipts')).toBeVisible();
  await expect(page.getByRole('button', {name: /20:00–20:05, revised 9 times, sealed, net 3/})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('list', {name: 'Window revisions newest first'})).toContainText('Supervisor matched the scan');
  await expect(page.getByRole('row').filter({hasText: 'T-999'})).toContainText('conflict');
  return errors;
}

test('desktop audits a gate outage, compares revisions, exports a pinned receipt, and writes corrections', async ({page, address}, info) => {
  await page.setViewportSize({width: 1390, height: 970});
  const errors = await exercise(page, address);
  await page.screenshot({path: info.outputPath('desktop-audit.png')});

  const scrubber = page.getByRole('slider', {name: 'Replay through receipt'});
  let resumeReplay;
  const pause = new Promise((resolve) => { resumeReplay = resolve; });
  const replayZero = /\/api\/view\?through=0(?:&|$)/;
  await page.route(replayZero, async (route) => {
    await pause;
    await route.continue();
  });
  try {
    await scrubber.focus();
    await page.keyboard.press('Home');
    await expect(page.getByText('Live · 14 receipts')).toBeVisible();
    await expect(page.getByRole('button', {name: 'Ingest scans'})).toBeDisabled();
    await expect(page.getByRole('button', {name: 'Advance watermark'})).toBeDisabled();
    await expect(page.getByRole('button', {name: 'Void scan east E-303'})).toBeDisabled();
  } finally {
    resumeReplay();
  }
  await expect(page.getByText('Replay · 0 of 14 receipts')).toBeVisible();
  for (let seq = 1; seq <= 4; seq++) {
    await page.getByRole('button', {name: 'Next receipt'}).click();
    await expect(page.getByText(`Replay · ${seq} of 14 receipts`)).toBeVisible();
  }
  const frozenWindow = page.getByRole('button', {name: /20:00–20:05, revised 4 times, closed, net 3/});
  await expect(frozenWindow).toContainText('3 in · 0 out');
  await expect(page.getByRole('button', {name: 'Ingest scans'})).toBeDisabled();
  const download = page.waitForEvent('download');
  await page.getByRole('link', {name: 'Export JSON'}).click();
  const saved = await download;
  const exported = JSON.parse(readFileSync(await saved.path(), 'utf8'));
  expect(exported.journal).toHaveLength(4);
  expect(exported.through).toBe(4);

  await page.getByRole('button', {name: 'Follow live'}).click();
  await page.getByRole('button', {name: 'Ingest scans'}).click();
  const dialog = page.getByRole('dialog', {name: 'Ingest scans'});
  const offline = {id: 'E-411', gate: 'east', ticket: 'T-501', direction: 'entry', eventAt: '2026-06-20T20:02:03.000Z'};
  await dialog.getByLabel('Scan payload').fill(JSON.stringify(offline) + '\n' + JSON.stringify(offline));
  await dialog.getByRole('button', {name: 'Ingest batch'}).click();
  await expect(page.locator('#notice')).toHaveText('Recorded 2 receipts. 1 held · 1 duplicate.');
  await expect(page.getByText('Live · 16 receipts')).toBeVisible();

  await page.getByRole('button', {name: 'Count scan east E-411'}).click();
  const correction = page.getByRole('dialog', {name: 'Correct a scan'});
  await correction.getByLabel('Reason').fill('Verified against the east gate sheet.');
  await correction.getByRole('button', {name: 'Count scan'}).click();
  await expect(page.getByText('Live · 17 receipts')).toBeVisible();
  await expect(page.getByRole('button', {name: /20:00–20:05, revised 10 times, sealed, net 4/})).toContainText('5 in · 1 out');
  await expect(page.getByRole('list', {name: 'Window revisions newest first'})).toContainText('Verified against the east gate sheet.');

  await page.getByRole('button', {name: 'Advance watermark'}).click();
  const watermark = page.getByRole('dialog', {name: 'Advance watermark'});
  await watermark.getByLabel('New timestamp (UTC)').fill('2026-06-20T20:21:00.000Z');
  await watermark.getByLabel('Reason').fill('Gate leads confirmed all scheduled uploads.');
  await watermark.getByRole('button', {name: 'Advance', exact: true}).click();
  await expect(page.getByText('Live · 18 receipts')).toBeVisible();
  await expect(page.locator('#watermark-value')).toHaveText('20:21:00');

  await page.getByRole('button', {name: 'Previous receipt'}).click();
  await expect(page.getByText('Replay · 17 of 18 receipts')).toBeVisible();
  const response = await page.request.post(address + '/api/ingest', {
    headers: {'X-Gategrain-Client': '1'},
    data: [{...offline, id: 'E-412', eventAt: '2026-06-20T20:22:00.000Z'}],
  });
  expect(response.status()).toBe(201);
  await expect(page.getByText('Replay · 17 of 19 receipts')).toBeVisible();
  await expect(page.getByRole('link', {name: 'Export JSON'})).toHaveAttribute('href', '/api/export?through=17');
  await page.getByRole('button', {name: 'Follow live'}).click();
  await expect(page.getByText('Live · 19 receipts')).toBeVisible();
  expect(errors).toEqual([]);
});

test('narrow layout keeps controls and full receipt details usable', async ({page, address}, info) => {
  await page.setViewportSize({width: 390, height: 940});
  const errors = await exercise(page, address);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByRole('button', {name: /20:05–20:10/}).click();
  await expect(page.locator('#history-description')).toContainText('20:05–20:10 UTC');
  await page.getByRole('button', {name: /20:00–20:05/}).click();
  await expect(page.locator('#history-description')).toContainText('20:00–20:05 UTC');
  await page.screenshot({path: info.outputPath('narrow-audit.png')});

  const receiptScroll = page.getByRole('table').locator('..');
  await receiptScroll.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
  await expect(page.getByRole('row').filter({hasText: '#14'}).getByText('voided', {exact: true})).toBeVisible();
  expect(await receiptScroll.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  await page.getByRole('button', {name: 'Ingest scans'}).click();
  await expect(page.getByRole('dialog', {name: 'Ingest scans'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', {name: 'Ingest scans'})).toBeHidden();
  expect(errors).toEqual([]);
});
