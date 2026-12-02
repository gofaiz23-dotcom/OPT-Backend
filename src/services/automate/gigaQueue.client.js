/**
 * Call existing Giga order-queue API (same as frontend add-to-queue).
 * Docs download happens inside Giga queue processing.
 */

function gigaBaseUrl() {
  return String(process.env.GIGA_BACKEND_URL || 'http://localhost:8001').replace(/\/$/, '');
}

function urlDedupeKey(url) {
  const path = String(url || '').split('?')[0];
  const base = path.split('/').pop() || path;
  return base.toLowerCase();
}

/**
 * Only printExpressInfo.shipmentInfo — never _rawResponse (duplicate URLs).
 * Single: label from shippingLabelURL
 * Combo LTL: label + bol per shipment
 */
export function extractUploadFromOrderJson(orderJson) {
  const upload = {
    shippingLabels: [],
    bolFiles: [],
    otherLabels: [],
  };
  const info = orderJson?.printExpressInfo;
  if (!info || typeof info !== 'object') return upload;
  const shipments = Array.isArray(info.shipmentInfo) ? info.shipmentInfo : [];
  const seenL = new Set();
  const seenB = new Set();
  const seenO = new Set();
  for (const s of shipments) {
    if (!s || typeof s !== 'object') continue;
    if (s.shippingLabelURL) {
      const k = urlDedupeKey(s.shippingLabelURL);
      if (k && !seenL.has(k)) {
        seenL.add(k);
        upload.shippingLabels.push(String(s.shippingLabelURL));
      }
    }
    if (s.bolFileURL) {
      const k = urlDedupeKey(s.bolFileURL);
      if (k && !seenB.has(k)) {
        seenB.add(k);
        upload.bolFiles.push(String(s.bolFileURL));
      }
    }
    if (Array.isArray(s.otherLabels)) {
      for (const u of s.otherLabels) {
        if (!u) continue;
        const k = urlDedupeKey(u);
        if (k && !seenO.has(k)) {
          seenO.add(k);
          upload.otherLabels.push(String(u));
        }
      }
    }
  }
  return upload;
}

export function uploadHasUrls(upload) {
  if (!upload || typeof upload !== 'object') return false;
  for (const key of ['shippingLabels', 'bolFiles', 'otherLabels']) {
    const arr = upload[key];
    if (Array.isArray(arr) && arr.some((u) => u && String(u).trim())) return true;
  }
  return false;
}

/**
 * POST /api/order-queue/{marketplace}
 */
export async function addOrderToGigaQueue({
  marketplace,
  orderId,
  accountId,
  orderJson,
  upload,
  listings,
  accessToken,
}) {
  const mp = encodeURIComponent(String(marketplace || 'GIGA').trim());
  const url = `${gigaBaseUrl()}/api/order-queue/${mp}`;

  const headers = {
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  } else if (process.env.INTERNALAPIKEY) {
    headers.INTERNALAPIKEY = process.env.INTERNALAPIKEY;
  }

  const body = {
    orderId: String(orderId),
    accountId: String(accountId || ''),
    orderJson: orderJson && typeof orderJson === 'object' ? orderJson : {},
    upload: upload && typeof upload === 'object' ? upload : extractUploadFromOrderJson(orderJson),
  };
  if (listings != null) body.listings = listings;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      success: false,
      error: json.detail || json.error || json.message || `Giga queue HTTP ${res.status}`,
      data: json,
    };
  }
  return { success: true, data: json };
}
