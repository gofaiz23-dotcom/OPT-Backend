/** Homelegance Shop LA settings — mirrors Giga webScrapping/settings.py */

function envOr(key, fallback) {
  const v = (process.env[key] || '').trim();
  return v || String(fallback);
}

function truthy(raw) {
  return ['true', '1', 'yes', 'on'].includes(String(raw || '').trim().toLowerCase());
}

export function getLoginUrl() {
  return envOr(
    'HOMELEGANCE_SCRAPE_LOGIN_URL',
    'https://shopla.homelegance.com/member/login.htm?websiteId=1'
  );
}

export function getUsername() {
  return (process.env.HOMELEGANCE_USERNAME || '').trim();
}

export function getPassword() {
  return (process.env.HOMELEGANCE_PASSWORD || '').trim();
}

export function openBrowser() {
  return truthy(envOr('HOMELEGANCE_SCRAPE_OPEN_BROWSER', 'on'));
}

export function getHeadless() {
  return truthy(envOr('HOMELEGANCE_SCRAPE_HEADLESS', 'true'));
}

export function getBrowserChannel() {
  return envOr('HOMELEGANCE_SCRAPE_BROWSER_CHANNEL', 'chrome').toLowerCase();
}

export function getPageLoadMs() {
  const n = parseInt(envOr('HOMELEGANCE_SCRAPE_PAGE_LOAD_MS', '90000'), 10);
  return Number.isFinite(n) ? Math.max(15000, n) : 90000;
}

export function getBrandName() {
  return envOr('HOMELEGANCE_SCRAPE_BRAND_NAME', 'Homelegance');
}

export function getSiteOrigin() {
  return 'https://shopla.homelegance.com';
}

export function getChromiumLaunchOptions() {
  return {
    headless: getHeadless(),
    channel: getBrowserChannel(),
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
  };
}
