/** Homelegance Shop LA + app defaults — keep secrets (user/pass) in .env only */

function truthy(raw) {
  return ['true', '1', 'yes', 'on'].includes(String(raw || '').trim().toLowerCase());
}

/** Rate limit (was RATE_LIMIT_* in .env) */
export const RATE_LIMIT_WINDOW_MS = 900000;
export const RATE_LIMIT_MAX_REQUESTS = 500;

const LOGIN_URL =
  'https://shopla.homelegance.com/member/login.htm?websiteId=1';
const OPEN_BROWSER = 'on';
const HEADLESS = false;
const BROWSER_CHANNEL = 'chrome';
const PAGE_LOAD_MS = 90000;
const BRAND_NAME = 'Homelegance';
const SITE_ORIGIN = 'https://shopla.homelegance.com';

export function getLoginUrl() {
  return LOGIN_URL;
}

export function getUsername() {
  return (process.env.HOMELEGANCE_USERNAME || '').trim();
}

export function getPassword() {
  return (process.env.HOMELEGANCE_PASSWORD || '').trim();
}

export function openBrowser() {
  return truthy(OPEN_BROWSER);
}

export function getHeadless() {
  return Boolean(HEADLESS);
}

export function getBrowserChannel() {
  return String(BROWSER_CHANNEL).toLowerCase();
}

export function getPageLoadMs() {
  return Math.max(15000, PAGE_LOAD_MS);
}

export function getBrandName() {
  return BRAND_NAME;
}

export function getSiteOrigin() {
  return SITE_ORIGIN;
}

export function getChromiumLaunchOptions() {
  return {
    headless: getHeadless(),
    channel: getBrowserChannel(),
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
  };
}
