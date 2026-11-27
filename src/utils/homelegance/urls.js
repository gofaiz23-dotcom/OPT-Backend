import { getSiteOrigin } from '../../config/homelegance/settings.js';

export function absUrl(url) {
  const u = String(url || '').trim();
  if (!u) return null;
  if (u.startsWith('http://') || u.startsWith('https://')) return u;
  return `${getSiteOrigin()}/${u.replace(/^\//, '')}`;
}
