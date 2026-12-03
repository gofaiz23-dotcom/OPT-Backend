/**
 * Read order_queue from Giga DB (same DATABASE_URL as AddToCartOrder).
 * Used so Homelegance APIs only need orderId (+ marketplace/brand) in the body.
 */
import prisma from '../../config/database.js';

function asObject(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

/** Build listingJson the same way the Order Queue UI did. */
export function buildListingJsonFromOrder(orderJson, brand = 'Homelegance', queueListings = null) {
  const oj = asObject(orderJson, {}) || {};
  const fromQueue = asObject(queueListings, null);

  if (fromQueue && typeof fromQueue === 'object') {
    if (fromQueue.items || fromQueue.listings || fromQueue.productCounts) {
      return { brand, ...fromQueue };
    }
    // Map of listing id → listing
    const keys = Object.keys(fromQueue);
    if (keys.length > 0) {
      return { brand, listings: fromQueue };
    }
  }

  const listings = {};
  const items = [];
  const productCounts = {};
  const lines = Array.isArray(oj.orderLineInfo)
    ? oj.orderLineInfo
    : Array.isArray(oj.lines)
      ? oj.lines
      : [];

  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const listing = line.listing || null;
    const lineQty = Math.max(
      1,
      parseInt(String(line.skuQty ?? line.quantity ?? line.qty ?? 1), 10) || 1
    );
    if (listing) {
      const key = listing.id || listing.newMasterSku || line.mpn || line.sku;
      if (key) listings[String(key)] = listing;
      const counts = listing.productCounts;
      if (counts && typeof counts === 'object' && !Array.isArray(counts)) {
        for (const [subSku, count] of Object.entries(counts)) {
          const sku = String(subSku || '').trim();
          if (!sku) continue;
          const perSet = Math.max(1, parseInt(String(count), 10) || 1);
          productCounts[sku] = (productCounts[sku] || 0) + perSet * lineQty;
        }
      }
    }
    items.push({
      sku: line.sku,
      mpn: line.mpn,
      subSku: line.subSku || line.sku || line.mpn,
      quantity: lineQty,
      itemPrice: line.itemPrice,
      listing: listing || null,
      productCounts:
        listing?.productCounts && typeof listing.productCounts === 'object'
          ? listing.productCounts
          : undefined,
    });
  }

  return {
    brand,
    items,
    listings: Object.keys(listings).length ? listings : undefined,
    productCounts: Object.keys(productCounts).length ? productCounts : undefined,
  };
}

/**
 * @returns {Promise<object|null>}
 */
export async function findOrderQueueByOrderId(orderId) {
  const id = String(orderId || '').trim();
  if (!id) return null;

  const rows = await prisma.$queryRawUnsafe(
    `SELECT
       order_id AS "orderId",
       account_id AS "accountId",
       order_json AS "orderJson",
       listings,
       upload,
       downloaded_upload AS "downloadedUpload",
       upload_done AS "uploadDone",
       mpn,
       sku,
       ship_types AS "shipTypes",
       pack_type AS "packType",
       is_combo AS "isCombo",
       warehouses,
       carriers,
       tracking_numbers AS "trackingNumbers",
       created_at AS "createdAt",
       updated_at AS "updatedAt"
     FROM order_queue
     WHERE order_id = $1
     LIMIT 1`,
    id
  );

  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0];
  return {
    orderId: row.orderId,
    accountId: row.accountId != null ? String(row.accountId) : null,
    orderJson: asObject(row.orderJson, null),
    listings: asObject(row.listings, null),
    upload: asObject(row.upload, null),
    downloadedUpload: asObject(row.downloadedUpload, null),
    uploadDone: Boolean(row.uploadDone),
    mpn: row.mpn != null ? String(row.mpn) : null,
    sku: row.sku != null ? String(row.sku) : null,
    shipTypes: row.shipTypes != null ? String(row.shipTypes) : null,
    packType: row.packType != null ? String(row.packType) : null,
    isCombo: Boolean(row.isCombo),
    warehouses: Array.isArray(row.warehouses) ? row.warehouses.map(String) : [],
    carriers: Array.isArray(row.carriers) ? row.carriers.map(String) : [],
    trackingNumbers: Array.isArray(row.trackingNumbers)
      ? row.trackingNumbers.map(String)
      : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Resolve full job payload from queue (preferred) with optional body overrides.
 */
export async function resolveQueueJobPayload({
  orderId,
  brand = 'Homelegance',
  marketplace = 'Giga',
  orderJsonOverride = null,
  listingJsonOverride = null,
} = {}) {
  const queue = await findOrderQueueByOrderId(orderId);
  if (!queue) {
    const err = new Error(`Order ${orderId} not found in order_queue`);
    err.status = 404;
    err.code = 'QUEUE_NOT_FOUND';
    throw err;
  }

  const orderJson =
    orderJsonOverride && typeof orderJsonOverride === 'object'
      ? orderJsonOverride
      : queue.orderJson || { orderNo: orderId };

  if (!orderJson.orderNo && !orderJson.order_no) {
    orderJson.orderNo = orderId;
  }

  const listingJson =
    listingJsonOverride && typeof listingJsonOverride === 'object'
      ? listingJsonOverride
      : buildListingJsonFromOrder(orderJson, brand, queue.listings);

  return {
    queue,
    orderId: String(queue.orderId || orderId),
    brand: String(brand || 'Homelegance').trim() || 'Homelegance',
    marketplace: String(marketplace || 'Giga').trim() || 'Giga',
    accountId: queue.accountId,
    orderJson,
    listingJson,
    denorm: {
      mpn: queue.mpn,
      sku: queue.sku,
      shipTypes: queue.shipTypes,
      packType: queue.packType,
      isCombo: queue.isCombo,
      warehouses: queue.warehouses,
      carriers: queue.carriers,
      trackingNumbers: queue.trackingNumbers,
      uploadDone: queue.uploadDone,
      accountId: queue.accountId,
    },
    upload: queue.upload,
    downloadedUpload: queue.downloadedUpload,
  };
}

export default {
  findOrderQueueByOrderId,
  buildListingJsonFromOrder,
  resolveQueueJobPayload,
};
