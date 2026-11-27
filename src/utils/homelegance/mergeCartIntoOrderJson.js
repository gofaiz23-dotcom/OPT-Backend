/**
 * Keep only Homelegance add-to-cart result on orderJson (no listing dump).
 */
export function mergeCartIntoOrderJson(orderJson, cartItems, meta = {}) {
  const base =
    orderJson && typeof orderJson === 'object' && !Array.isArray(orderJson)
      ? { ...orderJson }
      : {};

  const items = Array.isArray(cartItems) ? cartItems : [];

  base.addToCart = {
    items: items.map((i) => ({
      subSku: i.subSku ?? null,
      mainSku: i.mainSku ?? null,
      subUrl: i.subUrl ?? null,
      qtyRequested: i.qtyRequested ?? null,
      qtyAdded: i.qtyAdded ?? 0,
      unitPrice: i.unitPrice ?? null,
      totalPrice: i.totalPrice ?? null,
      surchargeFee: i.surchargeFee ?? null,
      currency: i.currency || 'USD',
      status: i.status ?? null,
      error: i.error ?? null,
    })),
    addedToCart: Boolean(meta.addedToCart),
    status: meta.status ?? null,
    dryRun: Boolean(meta.dryRun),
    action: meta.action || null,
    updatedAt: new Date().toISOString(),
  };

  return base;
}
