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

  if (meta.checkout && typeof meta.checkout === 'object') {
    const pdfDocs = Array.isArray(meta.checkout.pdfDocs) ? meta.checkout.pdfDocs : [];
    base.homeleganceOrder = {
      placed: Boolean(meta.checkout.placed || meta.status === 'order_placed'),
      shipping: meta.checkout.shipping || null,
      summary: meta.checkout.summary || null,
      purchaseOrder: meta.checkout.purchaseOrder || meta.checkout.shipping?.po || null,
      salesOrder: meta.checkout.salesOrder || null,
      pdfDocs: pdfDocs.map((d) => ({
        type: d.type || 'pdf',
        source: d.source || null,
        fileName: d.fileName || null,
        filePath: d.filePath || null,
        s3Key: d.s3Key || null,
        relativePath: d.relativePath || null,
        url: d.url || d.relativePath || null,
        purchaseOrder: d.purchaseOrder || null,
        salesOrder: d.salesOrder || null,
        brand: d.brand || 'Homelegance',
        orderId: d.orderId || null,
      })),
      docUrls: Array.isArray(meta.checkout.docUrls)
        ? meta.checkout.docUrls
        : pdfDocs.map((d) => d.url || d.relativePath || d.fileName).filter(Boolean),
      finalUrl: meta.checkout.finalUrl || null,
      updatedAt: new Date().toISOString(),
    };
  }

  return base;
}
