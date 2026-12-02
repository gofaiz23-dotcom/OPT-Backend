import 'dotenv/config';
import { chromium } from 'playwright';
import {
  getChromiumLaunchOptions,
  getLoginUrl,
  getPageLoadMs,
  getPassword,
  getUsername,
} from '../src/config/homelegance/settings.js';
import { OPEN_ORDERS_URL } from '../src/services/homelegance/step_4_checkout.service.js';

const PO = process.argv[2] || 'NG-CS697262442';

async function main() {
  const browser = await chromium.launch({
    ...getChromiumLaunchOptions(),
    headless: true,
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  await page.goto(getLoginUrl(), { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
  await page.fill('#username', getUsername());
  await page.fill('#password', getPassword());
  await page.click('#submitBtn');
  await page.waitForTimeout(3000);

  await page.goto(OPEN_ORDERS_URL, {
    waitUntil: 'domcontentloaded',
    timeout: getPageLoadMs(),
  });
  await page.waitForTimeout(3000);

  const poInput = page
    .locator('.el-form-item')
    .filter({ hasText: /Purchase\s*Order\s*#/i })
    .locator('input')
    .first();
  await poInput.fill(PO);
  await page.locator('button.el-button').filter({ hasText: /^Search$/i }).last().click();
  await page.waitForTimeout(3000);

  const popupP = context.waitForEvent('page', { timeout: 25000 });
  await page.evaluate((po) => {
    const want = String(po).replace(/\s+/g, '').toUpperCase();
    const tr = [...document.querySelectorAll('.el-table__body tr')].find((r) =>
      String(r.innerText || '')
        .replace(/\s+/g, '')
        .toUpperCase()
        .includes(want)
    );
    const el = [...(tr?.querySelectorAll('i.download-icon, i.icon-pdf') || [])][0];
    el?.click();
  }, PO);

  const popup = await popupP;
  await popup.waitForLoadState('domcontentloaded');
  await popup.waitForTimeout(4000);
  console.log('report url', popup.url());

  const ui = await popup.evaluate(() => {
    const interesting = [...document.querySelectorAll('a,button,input,img,span,div,td')].filter(
      (el) => {
        const t = [el.className, el.id, el.title, el.alt, el.value, el.textContent].join(' ');
        return /print|export|pdf|save|download/i.test(t);
      }
    );
    return interesting.slice(0, 50).map((el) => ({
      tag: el.tagName,
      id: el.id,
      cls: String(el.className || '').slice(0, 120),
      title: el.title || el.alt || '',
      text: (el.textContent || '').trim().slice(0, 80),
      onclick: (el.getAttribute('onclick') || '').slice(0, 250),
      href: el.getAttribute('href') || '',
    }));
  });
  console.log('ui', JSON.stringify(ui, null, 2));

  // Hook network during export
  const hits = [];
  popup.on('response', async (r) => {
    try {
      const ct = String(r.headers()['content-type'] || '');
      const u = r.url();
      if (!/pdf|octet|export|print|download|report|salesOrder/i.test(ct + u)) return;
      const b = Buffer.from(await r.body().catch(() => Buffer.alloc(0)));
      hits.push({
        status: r.status(),
        ct,
        bytes: b.length,
        isPdf: b.slice(0, 4).toString() === '%PDF',
        url: u.slice(0, 220),
        head: b.slice(0, 50).toString('latin1').replace(/\s+/g, ' '),
      });
    } catch {
      /* ignore */
    }
  });

  const dlP = popup.waitForEvent('download', { timeout: 20000 }).catch(() => null);

  // Prefer exportBtn then printBtn
  const clicked = await popup.evaluate(() => {
    const order = [
      '.exportBtn',
      'a.exportBtn',
      '[class*="exportBtn"]',
      '.printBtn',
      'a.printBtn',
      '[class*="printBtn"]',
      '[title*="Export"]',
      '[title*="Save"]',
      '[title*="PDF"]',
      '[title*="Print"]',
    ];
    for (const sel of order) {
      const el = document.querySelector(sel);
      if (el) {
        el.click();
        return { sel, cls: el.className, title: el.title || '', oc: el.getAttribute('onclick') || '' };
      }
    }
    return null;
  });
  console.log('clicked', clicked);

  await popup.waitForTimeout(5000);
  const dl = await dlP;
  if (dl) {
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const c of stream) chunks.push(Buffer.from(c));
    const b = Buffer.concat(chunks);
    console.log('download', {
      name: dl.suggestedFilename(),
      bytes: b.length,
      isPdf: b.slice(0, 4).toString() === '%PDF',
      producer: (b.toString('latin1').match(/\/Producer \(([^\)]*)\)/) || [])[1],
      creator: (b.toString('latin1').match(/\/Creator \(([^\)]*)\)/) || [])[1],
    });
  } else {
    console.log('no download event');
  }
  console.log('hits', JSON.stringify(hits, null, 2));

  // Also dump export JS snippet
  const jsHint = await popup.evaluate(async () => {
    try {
      const r = await fetch('/j/rsc/salesOrder/js/salesOrderHF.js');
      const t = await r.text();
      const parts = [];
      for (const key of ['export', 'print', 'pdf', 'save', 'PrintArea', 'download']) {
        const i = t.toLowerCase().indexOf(key);
        if (i >= 0) parts.push({ key, around: t.slice(Math.max(0, i - 80), i + 180) });
      }
      return parts.slice(0, 15);
    } catch (e) {
      return String(e);
    }
  });
  console.log('jsHint', JSON.stringify(jsHint, null, 2));

  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
