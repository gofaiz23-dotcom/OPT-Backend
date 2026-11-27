/**
 * Pull line items + quantities from orderJson / listingJson.
 *
 * Preferred source for Homelegance cart: listing.productCounts
 *   { "2243-76": 1, "2243-76B": 1 }  → subSku + qty
 *
 * Also supports Giga seller shape (orderLineInfo + skuQty + mpn) and common carts.
 */

function pushFromProductCounts(productCounts, lines, extra = {}) {
  if (!productCounts || typeof productCounts !== 'object' || Array.isArray(productCounts)) {
    return false;
  }
  let any = false;
  for (const [skuRaw, qtyRaw] of Object.entries(productCounts)) {
    const subSku = String(skuRaw || '').trim();
    if (!subSku) continue;
    const qty = Math.max(1, parseInt(qtyRaw, 10) || 1);
    lines.push({ subSku, qtyRequested: qty, ...extra });
    any = true;
  }
  return any;
}

export function extractOrderLines(orderJson, listingJson) {
  const order = orderJson && typeof orderJson === 'object' ? orderJson : {};
  const listing = listingJson && typeof listingJson === 'object' ? listingJson : {};
  const lines = [];

  const pushLine = (skuRaw, qtyRaw, extra = {}) => {
    const subSku = String(skuRaw || '').trim();
    if (!subSku) return;
    const qty = Math.max(1, parseInt(qtyRaw, 10) || 1);
    lines.push({ subSku, qtyRequested: qty, ...extra });
  };

  // 1) Prefer listingJson.productCounts (subSku → count)
  if (pushFromProductCounts(listing.productCounts, lines, { fromProductCounts: true })) {
    return mergeLines(lines);
  }

  // 2) Prefer productCounts nested on each order line's listing (× skuQty)
  if (Array.isArray(order.orderLineInfo)) {
    let fromNested = false;
    for (const item of order.orderLineInfo) {
      const nested = item?.listing?.productCounts;
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
      const lineQty = Math.max(
        1,
        parseInt(item.skuQty ?? item.quantity ?? item.qty ?? 1, 10) || 1
      );
      const scaled = {};
      for (const [sku, count] of Object.entries(nested)) {
        scaled[sku] = (parseInt(count, 10) || 1) * lineQty;
      }
      if (pushFromProductCounts(scaled, lines, { fromProductCounts: true, mpn: item?.mpn || null })) {
        fromNested = true;
      }
    }
    if (fromNested) return mergeLines(lines);
  }

  // 3) Fallback: bags of line items
  const bags = [];

  if (Array.isArray(order.orderLineInfo) && order.orderLineInfo.length) {
    bags.push(...order.orderLineInfo);
  }

  for (const key of ['items', 'lineItems', 'line_items', 'products', 'orderItems', 'order_items']) {
    const arr = order[key];
    if (Array.isArray(arr) && arr.length) bags.push(...arr);
  }

  if (Array.isArray(listing.items) && listing.items.length) {
    bags.push(...listing.items);
  }

  const edges = order?.lineItems?.edges;
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if (edge?.node) bags.push(edge.node);
    }
  }

  if (bags.length) {
    for (const item of bags) {
      if (!item || typeof item !== 'object') continue;

      // Per-item productCounts wins over single sku fields
      if (pushFromProductCounts(item.productCounts, lines, { fromProductCounts: true })) {
        continue;
      }
      if (pushFromProductCounts(item.listing?.productCounts, lines, { fromProductCounts: true })) {
        continue;
      }

      const listingSub =
        item.listing && typeof item.listing === 'object'
          ? item.listing.subSku || item.listing.sub_sku || item.listing.newMasterSku
          : null;

      const sku =
        item.mpn ||
        item.MPN ||
        listingSub ||
        item.subSku ||
        item.sub_sku ||
        item.sku ||
        item.SKU ||
        item.sellerSku ||
        item.vendorSku ||
        item.variant?.sku ||
        item.skuCode;

      const qty =
        item.skuQty ??
        item.quantity ??
        item.qty ??
        item.Quantity ??
        item.orderedQuantity ??
        item.currentQuantity ??
        1;

      if (Array.isArray(item.comboInfo) && item.comboInfo.length) {
        for (const combo of item.comboInfo) {
          const comboSku = combo?.subComboMpn || combo?.subComboSku;
          const comboQty = combo?.subComboSkuQty ?? qty;
          pushLine(comboSku, comboQty, { fromCombo: true, parentMpn: item.mpn || null });
        }
      }

      pushLine(sku, qty, {
        gigaSku: item.sku || null,
        mpn: item.mpn || null,
      });
    }
  }

  if (!lines.length) {
    const sku =
      order.subSku ||
      order.sub_sku ||
      order.sku ||
      order.mpn ||
      listing.subSku ||
      listing.sub_sku ||
      listing.sku;
    const qty = order.quantity ?? order.qty ?? order.skuQty ?? listing.quantity ?? 1;
    const qtyNum = typeof qty === 'object' ? 1 : qty;
    if (sku) {
      String(sku)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((s) => pushLine(s, qtyNum));
    }
  }

  return mergeLines(lines);
}

function mergeLines(lines) {
  const merged = new Map();
  for (const line of lines) {
    const prev = merged.get(line.subSku);
    if (prev) {
      prev.qtyRequested += line.qtyRequested;
      if (line.fromProductCounts) prev.fromProductCounts = true;
      if (line.mpn && !prev.mpn) prev.mpn = line.mpn;
      if (line.gigaSku && !prev.gigaSku) prev.gigaSku = line.gigaSku;
    } else {
      merged.set(line.subSku, {
        subSku: line.subSku,
        qtyRequested: line.qtyRequested,
        mpn: line.mpn || null,
        gigaSku: line.gigaSku || null,
        fromProductCounts: Boolean(line.fromProductCounts),
      });
    }
  }
  return [...merged.values()];
}
