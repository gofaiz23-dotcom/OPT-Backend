/**
 * Step 1 — Homelegance Shop LA login
 * Ported from Giga: webScrapping/step_1_login_service.py
 *
 * dryRun: skip browser; return planned login result only.
 */
import { chromium } from 'playwright';
import {
  getChromiumLaunchOptions,
  getLoginUrl,
  getPageLoadMs,
  getPassword,
  getUsername,
  openBrowser,
} from '../../config/homelegance/settings.js';

const session = {
  browser: null,
  context: null,
  page: null,
};

export function getBrowserSession() {
  return session;
}

export async function closeBrowserSession() {
  const { page, context, browser } = session;
  session.page = null;
  session.context = null;
  session.browser = null;
  try {
    if (page) await page.close();
  } catch {
    /* ignore */
  }
  try {
    if (context) await context.close();
  } catch {
    /* ignore */
  }
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
}

function loginStillVisible(url, html) {
  const u = String(url || '').toLowerCase();
  if (u.includes('/member/login')) return true;
  const h = String(html || '').toLowerCase();
  return (
    h.includes('id="jvform"') ||
    (h.includes('id="username"') && h.includes('id="password"') && h.includes('sign in'))
  );
}

async function loginOnPage(page, username, password, pageTimeout) {
  await page.waitForSelector('#username', { timeout: Math.min(20000, pageTimeout) });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('#submitBtn');
  await page.waitForLoadState('domcontentloaded', { timeout: pageTimeout });
}

/**
 * @param {{ dryRun?: boolean }} [opts]
 */
export async function runStep1Login(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const loginUrl = getLoginUrl();
  const pageTimeout = getPageLoadMs();
  const username = getUsername();
  const password = getPassword();

  const result = {
    step: 1,
    name: 'login',
    success: false,
    dryRun,
    loginUrl,
    error: null,
  };

  if (dryRun) {
    if (!username || !password) {
      result.error = 'HOMELEGANCE_USERNAME or HOMELEGANCE_PASSWORD not set in .env';
      return result;
    }
    result.success = true;
    result.message = 'Dry run — login skipped (credentials present)';
    return result;
  }

  if (!openBrowser()) {
    result.error = 'Browser disabled (HOMELEGANCE_SCRAPE_OPEN_BROWSER off)';
    return result;
  }
  if (!username || !password) {
    result.error = 'HOMELEGANCE_USERNAME or HOMELEGANCE_PASSWORD not set in .env';
    return result;
  }

  await closeBrowserSession();

  try {
    const launchOpts = getChromiumLaunchOptions();
    const browser = await chromium.launch(launchOpts);
    const context = await browser.newContext({
      acceptDownloads: true,
    });
    const page = await context.newPage();

    session.browser = browser;
    session.context = context;
    session.page = page;

    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: pageTimeout });
    await loginOnPage(page, username, password, pageTimeout);

    const html = await page.content();
    if (loginStillVisible(page.url(), html)) {
      result.error = 'Still on login page after SIGN IN (bad credentials or captcha)';
      await closeBrowserSession();
      return result;
    }

    result.success = true;
    return result;
  } catch (error) {
    result.error = error.message || String(error);
    await closeBrowserSession();
    return result;
  }
}
