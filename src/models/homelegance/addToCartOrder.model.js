import prisma from '../../config/database.js';

export function parseJsonField(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

export function stringifyJsonField(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

const DROPPED_JSON_KEYS = new Set([
  '_buffer',
  'subUrl',
  'loginUrl',
  'finalUrl',
  'salesOrder2Url',
  'selectable',
]);

function isVendorPageUrl(value) {
  if (typeof value !== 'string') return false;
  if (/\.pdf(\?|$)/i.test(value)) return false;
  if (/contabostorage|amazonaws\.com|s3[.-]/i.test(value)) return false;
  return /tablepageinit|shopla|\/login/i.test(value);
}

/**
 * Stored action JSON: no PDF bytes, no vendor page URLs, no calendar day list,
 * and no second copy of checkout inside a step.
 */
export function compactStoredJson(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object') return value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return undefined;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => compactStoredJson(item, seen))
      .filter((item) => item !== undefined);
  }
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (DROPPED_JSON_KEYS.has(key)) continue;
    if (child && child.type === 'Buffer' && Array.isArray(child.data)) continue;
    if (key === 'url' && isVendorPageUrl(child)) continue;
    out[key] = compactStoredJson(child, seen);
  }
  if (out.checkout && Array.isArray(out.steps)) {
    out.steps = out.steps.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      const next = { ...step };
      delete next.checkout;
      delete next.products;
      delete next.cartItems;
      return next;
    });
  }
  if (out.checkout && Array.isArray(out.checkout.steps)) {
    out.checkout.steps = out.checkout.steps.filter((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
      const keys = Object.keys(step);
      return !(keys.length === 1 && keys[0] === 'shipping');
    });
  }
  return out;
}

/** Drop PDF file bytes before a JSON column is written. The file stays on S3. */
export function omitStoredFileBytes(value, seen = new WeakSet()) {
  return compactStoredJson(value, seen);
}

function uniqueStrings(values = []) {
  const out = [];
  const seen = new Set();
  for (const raw of values || []) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** Pull denorm filter fields from request orderJson (same idea as OrderQueue). */
export function extractDenormFromOrderJson(orderJson) {
  const oj = orderJson && typeof orderJson === 'object' ? orderJson : {};
  const lines = Array.isArray(oj.orderLineInfo)
    ? oj.orderLineInfo
    : Array.isArray(oj.lines)
      ? oj.lines
      : [];

  const mpns = [];
  const skus = [];
  const warehouses = [];
  const carriers = [];
  const trackingNumbers = [];
  let isCombo = false;

  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    if (line.mpn) mpns.push(String(line.mpn));
    const sku = line.sku || line.sellerSku || line.merchantSku || line.MSKU;
    if (sku) skus.push(String(sku));
    if (line.isCombo === true || line.is_combo === true) isCombo = true;

    const wh =
      line.warehouse ||
      line.warehouseName ||
      line.warehouseCode ||
      line.fulfillmentWarehouse;
    if (wh) warehouses.push(String(wh));
    if (Array.isArray(line.warehouses)) {
      for (const w of line.warehouses) if (w) warehouses.push(String(w));
    }

    const carrier = line.carrier || line.shippingCarrier || line.carrierName;
    if (carrier) carriers.push(String(carrier));
    if (Array.isArray(line.carriers)) {
      for (const c of line.carriers) if (c) carriers.push(String(c));
    }

    const tn = line.trackingNumber || line.tracking || line.trackingNo;
    if (tn) trackingNumbers.push(String(tn));
    if (Array.isArray(line.trackingNumbers)) {
      for (const t of line.trackingNumbers) if (t) trackingNumbers.push(String(t));
    }
  }

  if (Array.isArray(oj.warehouses)) {
    for (const w of oj.warehouses) if (w) warehouses.push(String(w));
  }
  if (Array.isArray(oj.carriers)) {
    for (const c of oj.carriers) if (c) carriers.push(String(c));
  }
  if (Array.isArray(oj.trackingNumbers)) {
    for (const t of oj.trackingNumbers) if (t) trackingNumbers.push(String(t));
  }

  const accountId = oj.accountId ?? oj.account_id ?? null;
  const shipTypes = oj.shipTypes ?? oj.ship_types ?? null;
  const packType = oj.packType ?? oj.pack_type ?? null;

  return {
    mpn: uniqueStrings(mpns).join(', ') || null,
    sku: uniqueStrings(skus).join(', ') || null,
    accountId: accountId != null && String(accountId).trim() !== '' ? String(accountId).trim() : null,
    shipTypes: shipTypes != null && String(shipTypes).trim() !== '' ? String(shipTypes).trim() : null,
    packType: packType != null && String(packType).trim() !== '' ? String(packType).trim() : null,
    isCombo: Boolean(isCombo || oj.isCombo),
    warehouses: uniqueStrings(warehouses),
    carriers: uniqueStrings(carriers),
    trackingNumbers: uniqueStrings(trackingNumbers),
  };
}

export function deriveLegacyStatus(row) {
  if (!row) return 'pending';
  if (
    row.currentAction &&
    (row.addToCartStatus === 'running' ||
      row.placeOrderStatus === 'running' ||
      row.fetchPdfStatus === 'running')
  ) {
    return 'adding';
  }
  if (row.placeOrderStatus === 'success') return 'order_placed';
  if (row.addToCartStatus === 'success') return 'cart_ready';
  if (
    row.addToCartStatus === 'failed' ||
    row.placeOrderStatus === 'failed' ||
    row.fetchPdfStatus === 'failed'
  ) {
    return 'failed';
  }
  return 'pending';
}

export function findByOrderId(orderId) {
  return prisma.addToCartOrder.findUnique({
    where: { orderId: String(orderId) },
  });
}

/** Rows for many orderIds (queue Docs / JSON enrichment). */
export async function findByOrderIds(orderIds = []) {
  const ids = [...new Set((orderIds || []).map((id) => String(id || '').trim()).filter(Boolean))].slice(
    0,
    500
  );
  if (ids.length === 0) return [];
  return prisma.addToCartOrder.findMany({
    where: { orderId: { in: ids } },
    select: {
      orderId: true,
      brand: true,
      marketplace: true,
      errorMessage: true,
      currentAction: true,
      addToCartJson: true,
      placeOrderJson: true,
      fetchPdfJson: true,
      addToCartStatus: true,
      placeOrderStatus: true,
      fetchPdfStatus: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export function findById(id) {
  return prisma.addToCartOrder.findUnique({
    where: { id: Number(id) },
  });
}

export async function list({
  orderId,
  marketplace,
  brand,
  mpn,
  sku,
  isCombo,
  warehouse,
  carrier,
  trackingNumber,
  currentAction,
  addToCartStatus,
  placeOrderStatus,
  fetchPdfStatus,
  addedToCart,
  status,
  page = 1,
  limit = 20,
  take,
  skip,
} = {}) {
  const where = {};
  if (orderId) {
    where.orderId = { contains: String(orderId).trim(), mode: 'insensitive' };
  }
  if (marketplace) where.marketplace = String(marketplace);
  if (brand) where.brand = String(brand);
  if (mpn) where.mpn = { contains: String(mpn).trim(), mode: 'insensitive' };
  if (sku) where.sku = { contains: String(sku).trim(), mode: 'insensitive' };
  if (typeof isCombo === 'boolean') where.isCombo = isCombo;
  if (warehouse) where.warehouses = { has: String(warehouse).trim() };
  if (carrier) where.carriers = { has: String(carrier).trim() };
  if (trackingNumber) where.trackingNumbers = { has: String(trackingNumber).trim() };
  if (currentAction) where.currentAction = String(currentAction).trim();
  if (addToCartStatus) where.addToCartStatus = String(addToCartStatus).trim();
  if (placeOrderStatus) where.placeOrderStatus = String(placeOrderStatus).trim();
  if (fetchPdfStatus) where.fetchPdfStatus = String(fetchPdfStatus).trim();

  // Legacy query params mapped onto action statuses
  if (typeof addedToCart === 'boolean') {
    where.addToCartStatus = addedToCart ? 'success' : { not: 'success' };
  }
  if (status) {
    const s = String(status);
    if (s === 'order_placed') where.placeOrderStatus = 'success';
    else if (s === 'cart_ready') where.addToCartStatus = 'success';
    else if (s === 'adding') {
      where.OR = [
        { addToCartStatus: 'running' },
        { placeOrderStatus: 'running' },
        { fetchPdfStatus: 'running' },
      ];
    } else if (s === 'failed') {
      where.OR = [
        { addToCartStatus: 'failed' },
        { placeOrderStatus: 'failed' },
        { fetchPdfStatus: 'failed' },
      ];
    } else if (s === 'pending') {
      where.addToCartStatus = 'pending';
      where.placeOrderStatus = 'pending';
      where.fetchPdfStatus = 'pending';
    }
  }

  const pageNum = Math.max(Number(page) || 1, 1);
  const pageSize = Math.min(Math.max(Number(limit) || Number(take) || 20, 1), 200);
  const offset =
    skip != null && skip !== ''
      ? Math.max(Number(skip) || 0, 0)
      : (pageNum - 1) * pageSize;

  const [rows, total] = await Promise.all([
    prisma.addToCartOrder.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: pageSize,
      skip: offset,
      // Skip heavy TEXT JSON columns for fast list
      select: {
        id: true,
        orderId: true,
        brand: true,
        marketplace: true,
        accountId: true,
        mpn: true,
        sku: true,
        shipTypes: true,
        packType: true,
        isCombo: true,
        warehouses: true,
        carriers: true,
        trackingNumbers: true,
        currentAction: true,
        errorMessage: true,
        userId: true,
        userEmail: true,
        userName: true,
        addToCartStatus: true,
        placeOrderStatus: true,
        fetchPdfStatus: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.addToCartOrder.count({ where }),
  ]);

  const totalPages = Math.max(Math.ceil(total / pageSize) || 1, 1);
  return {
    rows,
    total,
    page: pageNum,
    limit: pageSize,
    totalPages,
  };
}

/** Normalize JWT / req.user into persisted actor columns. */
export function actorFromReqUser(user) {
  if (!user || typeof user !== 'object') {
    return { userId: null, userEmail: null, userName: null };
  }
  const userId =
    user.userId != null && String(user.userId).trim() !== ''
      ? String(user.userId).trim()
      : null;
  const userEmail =
    user.email != null && String(user.email).trim() !== ''
      ? String(user.email).trim()
      : null;
  const userNameRaw = user.name || user.fullName || user.username || null;
  const userName =
    userNameRaw != null && String(userNameRaw).trim() !== ''
      ? String(userNameRaw).trim()
      : null;
  return { userId, userEmail, userName };
}

export async function upsertPending({
  orderId,
  brand,
  marketplace,
  orderJson = null,
  denorm = null,
  resetActionStatuses = true,
  actor = null,
}) {
  const cols = denorm || extractDenormFromOrderJson(orderJson);
  const base = {
    brand: String(brand),
    marketplace: String(marketplace),
    mpn: cols.mpn ?? null,
    sku: cols.sku ?? null,
    accountId: cols.accountId != null && String(cols.accountId).trim() !== '' ? String(cols.accountId).trim() : null,
    shipTypes: cols.shipTypes != null && String(cols.shipTypes).trim() !== '' ? String(cols.shipTypes).trim() : null,
    packType: cols.packType != null && String(cols.packType).trim() !== '' ? String(cols.packType).trim() : null,
    isCombo: Boolean(cols.isCombo),
    warehouses: Array.isArray(cols.warehouses) ? cols.warehouses : [],
    carriers: Array.isArray(cols.carriers) ? cols.carriers : [],
    trackingNumbers: Array.isArray(cols.trackingNumbers) ? cols.trackingNumbers : [],
    errorMessage: null,
    currentAction: null,
  };

  if (actor && typeof actor === 'object') {
    if (actor.userId != null) base.userId = String(actor.userId);
    if (actor.userEmail != null) base.userEmail = String(actor.userEmail);
    if (actor.userName != null) base.userName = String(actor.userName);
  }

  const create = {
    orderId: String(orderId),
    ...base,
    addToCartStatus: 'pending',
    placeOrderStatus: 'pending',
    fetchPdfStatus: 'pending',
  };

  const update = { ...base };
  if (resetActionStatuses) {
    // Do not wipe prior success statuses on a fresh queue of another action —
    // caller can pass resetActionStatuses=false. Default: keep existing statuses.
  }

  return prisma.addToCartOrder.upsert({
    where: { orderId: String(orderId) },
    create,
    update,
  });
}

export async function markActionRunning(orderId, action, actor = null) {
  const data = {
    currentAction: String(action),
    errorMessage: null,
  };
  if (action === 'place_order') data.placeOrderStatus = 'running';
  else if (action === 'fetch_pdf') data.fetchPdfStatus = 'running';
  else data.addToCartStatus = 'running';

  if (actor && typeof actor === 'object') {
    if (actor.userId != null) data.userId = String(actor.userId);
    if (actor.userEmail != null) data.userEmail = String(actor.userEmail);
    if (actor.userName != null) data.userName = String(actor.userName);
  }

  return prisma.addToCartOrder.update({
    where: { orderId: String(orderId) },
    data,
  });
}

/**
 * Atomic claim: set action to running only if no action is already running.
 * Blocks multi-user / double-click for the same orderId.
 * @returns {Promise<{ claimed: boolean, row: object|null }>}
 */
export async function tryClaimOrderJob(orderId, action, actor = null) {
  const id = String(orderId || '').trim();
  if (!id) return { claimed: false, row: null };

  const data = {
    currentAction: String(action || 'add_to_cart'),
    errorMessage: null,
  };
  if (action === 'place_order') data.placeOrderStatus = 'running';
  else if (action === 'fetch_pdf') data.fetchPdfStatus = 'running';
  else data.addToCartStatus = 'running';

  if (actor && typeof actor === 'object') {
    if (actor.userId != null) data.userId = String(actor.userId);
    if (actor.userEmail != null) data.userEmail = String(actor.userEmail);
    if (actor.userName != null) data.userName = String(actor.userName);
  }

  const result = await prisma.addToCartOrder.updateMany({
    where: {
      orderId: id,
      AND: [
        { addToCartStatus: { not: 'running' } },
        { placeOrderStatus: { not: 'running' } },
        { fetchPdfStatus: { not: 'running' } },
      ],
    },
    data,
  });

  if (result.count !== 1) {
    const row = await findByOrderId(id);
    return { claimed: false, row };
  }
  const row = await findByOrderId(id);
  return { claimed: true, row };
}

/**
 * Persist one action result (success or mid-fail).
 * @param {'add_to_cart'|'place_order'|'fetch_pdf'} action
 */
export async function markActionResult(
  orderId,
  {
    action,
    status,
    errorMessage = null,
    json = null,
    alsoSetAddToCartStatus = null,
    denorm = null,
  }
) {
  const data = {
    currentAction: null,
    errorMessage: errorMessage || null,
  };

  const payload = stringifyJsonField(compactStoredJson(json));

  if (action === 'place_order') {
    data.placeOrderStatus = String(status);
    if (payload != null) data.placeOrderJson = payload;
  } else if (action === 'fetch_pdf') {
    data.fetchPdfStatus = String(status);
    if (payload != null) data.fetchPdfJson = payload;
  } else {
    data.addToCartStatus = String(status);
    if (payload != null) data.addToCartJson = payload;
  }

  if (alsoSetAddToCartStatus) {
    data.addToCartStatus = String(alsoSetAddToCartStatus);
    // When place_order also completed cart, mirror cart blob if missing pieces
    if (alsoSetAddToCartStatus === 'success' && payload != null && action === 'place_order') {
      // leave addToCartJson as-is unless empty — controller may set both
    }
  }

  if (denorm && typeof denorm === 'object') {
    if (denorm.mpn !== undefined) data.mpn = denorm.mpn;
    if (denorm.sku !== undefined) data.sku = denorm.sku;
    if (denorm.isCombo !== undefined) data.isCombo = Boolean(denorm.isCombo);
    if (Array.isArray(denorm.warehouses)) data.warehouses = denorm.warehouses;
    if (Array.isArray(denorm.carriers)) data.carriers = denorm.carriers;
    if (Array.isArray(denorm.trackingNumbers)) data.trackingNumbers = denorm.trackingNumbers;
  }

  return prisma.addToCartOrder.update({
    where: { orderId: String(orderId) },
    data,
  });
}

/**
 * Delete rows whose createdAt is within [startDate, endDate] (inclusive calendar days, UTC day bounds).
 * @returns {{ count: number }}
 */
export async function deleteByCreatedAtRange(startDate, endDate) {
  const start = String(startDate || '').trim();
  const end = String(endDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    const err = new Error('startDate and endDate must be YYYY-MM-DD');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (start > end) {
    const err = new Error('startDate must be on or before endDate');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const gte = new Date(`${start}T00:00:00.000Z`);
  const lte = new Date(`${end}T23:59:59.999Z`);

  const result = await prisma.addToCartOrder.deleteMany({
    where: {
      createdAt: { gte, lte },
    },
  });
  return { count: result.count || 0, startDate: start, endDate: end };
}

/** @deprecated use markActionRunning / markActionResult */
export async function markAdding(orderId) {
  return markActionRunning(orderId, 'add_to_cart');
}

/** @deprecated use markActionResult */
export async function markResult(orderId, opts = {}) {
  const action =
    opts.action === 'place_order'
      ? 'place_order'
      : opts.action === 'fetch_pdf'
        ? 'fetch_pdf'
        : 'add_to_cart';
  return markActionResult(orderId, {
    action,
    status: opts.status === 'failed' || opts.failed ? 'failed' : opts.actionStatus || 'success',
    errorMessage: opts.errorMessage,
    json: opts.json || opts.cartItems || opts.orderJson || null,
    alsoSetAddToCartStatus: opts.alsoSetAddToCartStatus,
    denorm: opts.denorm,
  });
}

export default {
  parseJsonField,
  stringifyJsonField,
  extractDenormFromOrderJson,
  deriveLegacyStatus,
  actorFromReqUser,
  findByOrderId,
  findByOrderIds,
  deleteByCreatedAtRange,
  findById,
  list,
  upsertPending,
  markActionRunning,
  tryClaimOrderJob,
  markActionResult,
  markAdding,
  markResult,
};
