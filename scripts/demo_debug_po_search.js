/**
 * Debug PO search on Open Orders / Past Orders with visible browser.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { runStep1Login, closeBrowserSession, getBrowserSession } from '../src/services/homelegance/step_1_login.service.js';
import { OPEN_ORDERS_URL } from '../src/services/homelegance/step_4_checkout.service.js';
import { getPageLoadMs } from '../src/config/homelegance/settings.js';

const po = String(process.argv[2] || 'NG-CA695829585').trim();
const outDir = path.resolve('downloads/homelegance-pdfs');
fs.mkdirSync(outDir, { recursive: true });

const login = await runStep1Login({ dryRun: false });
if (!login.success) {
  console.error('login failed', login.error);
  process.exit(1);
}
const page = getBrowserSession().page;

await page.goto(OPEN_ORDERS_URL, { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
await page.waitForTimeout(3000);

// Page title / headings
const heading = await page.evaluate(() => {
  const h = document.querySelector('h1,h2,h3,.page-title')?.innerText || '';
  const bodyStart = (document.body.innerText || '').slice(0, 400);
  return { h, bodyStart };
});
console.log('[debug] heading', heading);

// Fill PO with Playwright locator (Vue-friendly)
const poInput = page.locator('.el-form-item').filter({ hasText: /Purchase\s*Order\s*#/i }).locator('input').first();
await poInput.click({ timeout: 10000 });
await poInput.fill('');
await poInput.type(po, { delay: 30 });
await page.waitForTimeout(500);
console.log('[debug] PO input value', await poInput.inputValue());

await page.locator('button:has-text("Search")').first().click();
await page.waitForTimeout(3500);

await page.screenshot({ path: path.join(outDir, `po-search-${po.replace(/[^\w-]/g, '_')}.png`), fullPage: true });

const table = await page.evaluate((poVal) => {
  const rows = [...document.querySelectorAll('.el-table__body tr')].map((tr) =>
    (tr.innerText || '').replace(/\s+/g, ' ').trim()
  );
  const links = [...document.querySelectorAll('.el-table__body a')].map((a) => (a.textContent || '').trim());
  const total = document.body.innerText.match(/Total\s+(\d+)/i)?.[1] || null;
  return { rowCount: rows.length, rows: rows.slice(0, 15), links: links.slice(0, 15), total, hasPo: rows.some((r) => r.includes(poVal)) };
}, po);
console.log('[debug] table', JSON.stringify(table, null, 2));

// Try Past Orders menu if empty
if (!table.hasPo) {
  console.log('[debug] trying Past Orders nav…');
  await page.evaluate(() => {
    const a = [...document.querySelectorAll('a, span, li')].find((el) =>
      /^Past\s*Orders$/i.test((el.textContent || '').trim())
    );
    a?.click();
  });
  await page.waitForTimeout(4000);
  const url = page.url();
  console.log('[debug] after Past Orders click', url);

  const poInput2 = page.locator('.el-form-item').filter({ hasText: /Purchase\s*Order\s*#/i }).locator('input').first();
  if ((await poInput2.count()) > 0) {
    await poInput2.click();
    await poInput2.fill('');
    await poInput2.type(po, { delay: 30 });
    await page.locator('button:has-text("Search")').first().click();
    await page.waitForTimeout(3500);
    await page.screenshot({ path: path.join(outDir, `po-past-${po.replace(/[^\w-]/g, '_')}.png`), fullPage: true });
    const table2 = await page.evaluate((poVal) => {
      const rows = [...document.querySelectorAll('.el-table__body tr')].map((tr) =>
        (tr.innerText || '').replace(/\s+/g, ' ').trim()
      );
      const links = [...document.querySelectorAll('.el-table__body a')].map((a) => (a.textContent || '').trim());
      return { rowCount: rows.length, rows: rows.slice(0, 15), links: links.slice(0, 15), hasPo: rows.some((r) => r.includes(poVal)), url: location.href };
    }, po);
    console.log('[debug] past table', JSON.stringify(table2, null, 2));
  }
}

console.log('[debug] leaving browser open 20s so you can look…');
await page.waitForTimeout(20000);
await closeBrowserSession();
process.exit(0);
