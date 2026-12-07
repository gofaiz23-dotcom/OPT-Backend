/**
 * Step 2 — Resolve Homelegance cart lines from Brands_Main_Sku_Inventory
 * (MainSkuInventory: https://team.hawaslytech.com/MainSkuInventory)
 *
 * Concern: order often has ONE sku, but the set has multiple parts (sub_sku[]).
 * Example: main_sku "2243-76*7" → sub_sku ["2243-76","2243-76B","2243A","2243S"]
 *
 * Flow:
 *   1) extractOrderLines (productCounts preferred)
 *   2) MainSkuInventory match
 *   3) If row has multiple sub_sku + mainSku has * / collections → Batch Input
 *      uses mainSku once (e.g. 5414-95*), not each part (5414-95, 5414-95B)
 *   4) Else if line from productCounts → that part's model
 *   5) Else if multi sub_sku → expand parts; else single-part row
 */
import nodePrisma from '../../config/nodeDatabase.js';
import { getBrandName } from '../../config/homelegance/settings.js';
import { extractOrderLines } from '../../utils/homelegance/orderLines.js';

function norm(s) {
  return String(s || '')
    .trim()
    .toLowerCase();
}

function skuBase(sku) {
  return String(sku || '')
    .trim()
    .replace(/-HNF$/i, '')
    .replace(/-BOX\d+$/i, '')
    .replace(/\s*\(NEW\)\s*$/i, '')
    .trim();
}

/** Prefer exact main_sku, then exact sub_sku member, then fuzzy. */
function pickBestRow(rows, sku) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const n = norm(sku);
  const base = norm(skuBase(sku));

  const exactMain = rows.find((r) => norm(r.mainSku) === n || norm(r.mainSku) === base);
  if (exactMain) return exactMain;

  const exactSub = rows.find(
    (r) =>
      Array.isArray(r.subSku) &&
      r.subSku.some((s) => norm(s) === n || norm(s) === base)
  );
  if (exactSub) return exactSub;

  return rows[0];
}

async function queryInventoryMatches(sku, brandName, { limit = 15 } = {}) {
  const raw = String(sku || '').trim();
  if (!raw) return [];
  const base = skuBase(raw);

  const rows = await nodePrisma.$queryRaw`
    SELECT id, brand, main_sku AS "mainSku", sub_sku AS "subSku",
           main_url AS "mainUrl", sub_url AS "subUrl", types, quantity
    FROM "Brands_Main_Sku_Inventory"
    WHERE lower(brand) = lower(${brandName})
      AND (
        ${raw} = ANY(sub_sku)
        OR lower(main_sku) = lower(${raw})
        OR lower(main_sku) = lower(${base})
        OR lower(replace(main_sku, '*', '')) = lower(${base})
        OR main_sku ILIKE ${'%' + base + '%'}
        OR EXISTS (
          SELECT 1 FROM unnest(COALESCE(sub_sku, ARRAY[]::text[])) AS s(val)
          WHERE lower(s.val) = lower(${raw})
             OR lower(s.val) = lower(${base})
             OR s.val ILIKE ${'%' + base + '%'}
        )
      )
    ORDER BY
      CASE
        WHEN lower(main_sku) = lower(${raw}) THEN 0
        WHEN lower(main_sku) = lower(${base}) THEN 1
        WHEN ${raw} = ANY(sub_sku) THEN 2
        ELSE 3
      END,
      id ASC
    LIMIT ${limit}
  `;

  return Array.isArray(rows) ? rows : [];
}

/** Exact part row: main_sku equals part, or sole/member sub_sku with its own URL. */
async function findExactPartRow(partSku, brandName) {
  const raw = String(partSku || '').trim();
  if (!raw) return null;

  const rows = await nodePrisma.$queryRaw`
    SELECT id, brand, main_sku AS "mainSku", sub_sku AS "subSku",
           main_url AS "mainUrl", sub_url AS "subUrl", types, quantity
    FROM "Brands_Main_Sku_Inventory"
    WHERE lower(brand) = lower(${brandName})
      AND (
        lower(main_sku) = lower(${raw})
        OR (
          cardinality(COALESCE(sub_sku, ARRAY[]::text[])) = 1
          AND lower(sub_sku[1]) = lower(${raw})
        )
      )
      AND sub_url IS NOT NULL
      AND trim(sub_url) <> ''
    ORDER BY
      CASE WHEN lower(main_sku) = lower(${raw}) THEN 0 ELSE 1 END,
      id ASC
    LIMIT 3
  `;

  if (!Array.isArray(rows) || !rows.length) return null;
  return rows[0];
}

/**
 * Qty for an expanded part:
 * - productCounts / line qty when already a part line
 * - inventory.quantity object keys when present (count = lineQty each)
 * - else lineQty (usually 1)
 */
function qtyForPart(partSku, lineQty, quantityJson) {
  const q = Math.max(1, Number(lineQty) || 1);
  if (quantityJson && typeof quantityJson === 'object' && !Array.isArray(quantityJson)) {
    const key = Object.keys(quantityJson).find((k) => norm(k) === norm(partSku));
    if (key != null) {
      const cell = quantityJson[key];
      // quantity is warehouse map — still order `q` units of this part
      if (typeof cell === 'number') return Math.max(1, cell) * q;
      return q;
    }
  }
  return q;
}

/**
 * Expand one order line into cartable part products via MainSkuInventory.
 */
async function resolveLineToProducts(line, brandName) {
  const sku = String(line.subSku || '').trim();
  const lineQty = Math.max(1, Number(line.qtyRequested) || 1);
  const matches = await queryInventoryMatches(sku, brandName);
  const parent = pickBestRow(matches, sku);

  if (!parent) {
    // Batch Input only needs the model# — productCounts SKUs are still usable
    if (line.fromProductCounts && sku) {
      return [
        {
          subSku: sku,
          qtyRequested: lineQty,
          mainSku: null,
          subUrl: null,
          status: 'found',
          error: null,
          note: 'No inventory row — using productCounts model for Batch Input',
        },
      ];
    }
    return [
      {
        subSku: sku,
        qtyRequested: lineQty,
        mainSku: null,
        subUrl: null,
        status: 'not_found',
        error: `Not found in Brands_Main_Sku_Inventory (MainSkuInventory) for brand ${brandName}`,
      },
    ];
  }

  const subList = Array.isArray(parent.subSku)
    ? parent.subSku.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const mainSku = String(parent.mainSku || '').trim();
  const types = String(parent.types || '').toLowerCase();
  // Multi-sub collections (e.g. mainSku "5414-95*", types "collections"):
  // Homelegance Create Orders Batch Input uses the starred main model once — not each part.
  const isMultiPartSet =
    subList.length > 1 &&
    (mainSku.includes('*') || types.includes('collection'));

  if (isMultiPartSet && mainSku) {
    return [
      {
        subSku: mainSku,
        qtyRequested: lineQty,
        mainSku,
        subUrl: parent.subUrl || parent.mainUrl || null,
        status: 'found',
        error: null,
        expandedFrom: mainSku,
        parts: subList,
        note: 'Multi-sub MainSkuInventory row — Batch Input uses mainSku',
      },
    ];
  }

  // productCounts already listed each part → do not expand siblings again
  const alreadyPartLine = Boolean(line.fromProductCounts);
  const shouldExpand = !alreadyPartLine && subList.length > 1;

  const partSkus = shouldExpand ? subList : [sku];
  const products = [];

  for (const partSku of partSkus) {
    const partRow = await findExactPartRow(partSku, brandName);
    const subUrl =
      (partRow && (partRow.subUrl || partRow.mainUrl)) ||
      parent.subUrl ||
      parent.mainUrl ||
      null;

    // Batch Input uses model#; subUrl is optional
    products.push({
      subSku: partSku,
      qtyRequested: alreadyPartLine
        ? lineQty
        : qtyForPart(partSku, lineQty, parent.quantity),
      mainSku: partRow?.mainSku || parent.mainSku,
      subUrl: subUrl || null,
      status: 'found',
      error: null,
      expandedFrom: shouldExpand ? parent.mainSku : null,
    });
  }

  return products;
}

export async function findHomeleganceSkuBySubSku(subSku, brand = getBrandName()) {
  const rows = await queryInventoryMatches(subSku, brand, { limit: 5 });
  return pickBestRow(rows, subSku);
}

/**
 * @param {{ orderJson: object, listingJson: object, brand?: string, dryRun?: boolean }} opts
 */
export async function runStep2SearchProduct(opts = {}) {
  const { orderJson, listingJson, brand, dryRun = false } = opts;
  const brandName = brand || getBrandName();
  const lines = extractOrderLines(orderJson, listingJson);

  const result = {
    step: 2,
    name: 'search_product',
    success: false,
    dryRun: Boolean(dryRun),
    brand: brandName,
    products: [],
    error: null,
  };

  if (!lines.length) {
    result.error = 'No product lines (subSku/sku + quantity) found in orderJson/listingJson';
    return result;
  }

  console.log(
    `[Homelegance step2] lines=${lines.length} fromProductCounts=${lines.some((l) => l.fromProductCounts)} skus=${lines.map((l) => l.subSku).join(',')}`
  );

  for (const line of lines) {
    const parts = await resolveLineToProducts(line, brandName);
    result.products.push(...parts);
  }

  // Dedupe same subSku (keep higher qty)
  const merged = new Map();
  for (const p of result.products) {
    const key = norm(p.subSku);
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, p);
      continue;
    }
    if (p.status === 'found' && prev.status !== 'found') {
      merged.set(key, { ...p, qtyRequested: Math.max(prev.qtyRequested, p.qtyRequested) });
    } else {
      prev.qtyRequested = Math.max(prev.qtyRequested, p.qtyRequested);
      if (!prev.subUrl && p.subUrl) {
        prev.subUrl = p.subUrl;
        prev.mainSku = p.mainSku || prev.mainSku;
        prev.status = p.status;
        prev.error = p.error;
      }
    }
  }
  result.products = [...merged.values()];

  // Found = resolvable model# (subUrl optional — Batch Input does not need it)
  const found = result.products.filter((p) => p.status === 'found' && p.subSku);
  const allFound =
    result.products.length > 0 && result.products.every((p) => p.status === 'found' && p.subSku);
  result.success = allFound;

  console.log(
    `[Homelegance step2] resolved products=${result.products.length} found=${found.length} → ${found.map((p) => `${p.subSku}@${p.qtyRequested}`).join(', ')}`
  );

  if (!allFound) {
    result.error = result.products
      .filter((p) => p.status !== 'found' || !p.subSku)
      .map((p) => `${p.subSku}: ${p.error || p.status}`)
      .join('; ');
  }
  return result;
}
