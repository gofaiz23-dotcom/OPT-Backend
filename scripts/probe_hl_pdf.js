/**
 * Probe: what does Download column actually return?
 * Login → Open Orders → PO search → click PDF → log responses + print-report HTML links.
 */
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

async function login(page) {
  await page.goto(getLoginUrl(), { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', getUsername());
  await page.fill('#password', getPassword());
  await page.click('#submitBtn');
  await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() });
  await page.waitForTimeout(3000);
  console.log('after login url', page.url());
}

async function main() {
  const browser = await chromium.launch({
    ...getChromiumLaunchOptions(),
    headless: true,
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  const responses = [];
  context.on('response', async (r) => {
    const ct = String(r.headers()['content-type'] || '');
    const u = r.url();
    if (
      /pdf|printSales|salesOrder|octet/i.test(ct + u) ||
      r.status() >= 300
    ) {
      let head = '';
      try {
        const b = Buffer.from(await r.body());
        head = b.slice(0, 40).toString('latin1').replace(/\s+/g, ' ');
        responses.push({
          status: r.status(),
          ct,
          bytes: b.length,
          isPdf: b.slice(0, 4).toString() === '%PDF',
          url: u.slice(0, 200),
          head: head.slice(0, 80),
        });
      } catch {
        responses.push({ status: r.status(), ct, url: u.slice(0, 200), err: 'body' });
      }
    }
  });

  console.log('login…');
  await login(page);
  console.log('open orders…', OPEN_ORDERS_URL);
  await page.goto(OPEN_ORDERS_URL, { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
  await page.waitForTimeout(3000);

  const poInput = page
    .locator('.el-form-item')
    .filter({ hasText: /Purchase\s*Order\s*#/i })
    .locator('input')
    .first();
  await poInput.fill(PO);
  await page.locator('button.el-button').filter({ hasText: /^Search$/i }).last().click();
  await page.waitForTimeout(3000);

  const meta = await page.evaluate((po) => {
    const want = String(po).replace(/\s+/g, '').toUpperCase();
    const tr = [...document.querySelectorAll('.el-table__body tr')].find((r) =>
      String(r.innerText || '')
        .replace(/\s+/g, '')
        .toUpperCase()
        .includes(want)
    );
    if (!tr) return { found: false };
    const html = tr.innerHTML.slice(0, 4000);
    const onclicks = [...tr.querySelectorAll('[onclick], a, i, img, button')].map((el) => ({
      tag: el.tagName,
      cls: String(el.className || '').slice(0, 80),
      href: el.getAttribute('href'),
      oc: (el.getAttribute('onclick') || '').slice(0, 300),
      title: el.getAttribute('title') || '',
    }));
    return { found: true, onclicks, htmlSnippet: html.slice(0, 1500) };
  }, PO);
  console.log('row meta', JSON.stringify(meta, null, 2));

  const popupP = context.waitForEvent('page', { timeout: 20000 }).catch(() => null);
  await page.evaluate((po) => {
    const want = String(po).replace(/\s+/g, '').toUpperCase();
    const tr = [...document.querySelectorAll('.el-table__body tr')].find((r) =>
      String(r.innerText || '')
        .replace(/\s+/g, '')
        .toUpperCase()
        .includes(want)
    );
    const el = [...(tr?.querySelectorAll('a, button, i, img, span') || [])].find((e) =>
      /pdf/i.test([e.className, e.title, e.getAttribute('aria-label'), e.textContent].join(' '))
    );
    (el?.closest('a, button') || el)?.click();
  }, PO);

  const popup = await popupP;
  console.log('popup', popup ? popup.url() : null);
  if (popup) {
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    await popup.waitForTimeout(2000);
    const info = await popup.evaluate(() => {
      const links = [...document.querySelectorAll('a[href], embed, iframe, object, form')].map((el) => ({
        tag: el.tagName,
        href: el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data') || el.getAttribute('action'),
        type: el.getAttribute('type'),
      }));
      const scripts = [...document.scripts]
        .map((s) => s.src || (s.textContent || '').slice(0, 200))
        .filter((s) => /pdf|print|salesOrder/i.test(s));
      return {
        url: location.href,
        title: document.title,
        textHead: (document.body?.innerText || '').slice(0, 500),
        links,
        scripts: scripts.slice(0, 20),
        hasPdfEmbed: !!document.querySelector('embed[type*="pdf"], iframe[src*="pdf"]'),
      };
    });
    console.log('popup page', JSON.stringify(info, null, 2));
    await popup.close().catch(() => {});
  }

  console.log('network hits', JSON.stringify(responses.slice(-40), null, 2));
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
