import StatusModel from '../../models/status.model.js';
import AddToCartOrderModel from '../../models/homelegance/addToCartOrder.model.js';

function isStepDone(raw) {
  const s = String(raw || '').toLowerCase();
  return s === 'success' || s === 'done' || s === 'completed' || s === 'skipped';
}

function hasHomelegancePdfDocs(orderJson) {
  const hl = orderJson?.homeleganceOrder;
  if (!hl || typeof hl !== 'object') return false;
  if (hl.homeleganceDocUrl) return true;
  if (Array.isArray(hl.pdfDocs) && hl.pdfDocs.length > 0) return true;
  if (Array.isArray(hl.docUrls) && hl.docUrls.length > 0) return true;
  return false;
}

function patchFromCart(run, cart) {
  const cartStatus = String(cart.status || '').toLowerCase();
  const pdfDone = hasHomelegancePdfDocs(cart.orderJson);
  const cartDone =
    cart.addedToCart ||
    cartStatus === 'cart_ready' ||
    cartStatus === 'order_placed' ||
    cartStatus === 'rehearsal_ok';
  const placed = cartStatus === 'order_placed' || cartStatus === 'rehearsal_ok';

  const patch = {};
  if (cartDone && !isStepDone(run.addToCartStatus)) {
    patch.addToCartStatus = 'success';
  } else if (
    (cartStatus === 'failed' || cartStatus === 'partial') &&
    !isStepDone(run.addToCartStatus)
  ) {
    patch.addToCartStatus = 'failed';
  }
  if (placed && !isStepDone(run.placeOrderStatus)) {
    patch.placeOrderStatus = 'success';
  }
  if (pdfDone && !isStepDone(run.downloadPurchaseOrderDocStatus)) {
    patch.downloadPurchaseOrderDocStatus = 'success';
  }
  return patch;
}

function cartNeedsBackfill(cart) {
  if (!cart) return false;
  const cartStatus = String(cart.status || '').toLowerCase();
  const pdfDone = hasHomelegancePdfDocs(cart.orderJson);
  const cartDone =
    cart.addedToCart ||
    cartStatus === 'cart_ready' ||
    cartStatus === 'order_placed' ||
    cartStatus === 'rehearsal_ok';
  return Boolean(cartDone || pdfDone || cartStatus === 'failed' || cartStatus === 'partial');
}

/**
 * Backfill Status steps from AddToCartOrder (e.g. PDF downloaded before Status wiring).
 * Creates a Status row when cart evidence exists but Status is missing.
 */
export async function backfillStatusFromCart(orderId) {
  const id = String(orderId || '').trim();
  if (!id) return null;

  const cart = await AddToCartOrderModel.findByOrderId(id).catch(() => null);
  if (!cart || !cartNeedsBackfill(cart)) {
    return StatusModel.findLatestByOrderId(id);
  }

  const run = await ensureStatusRun({
    orderId: id,
    brand: cart.brand,
    marketplace: cart.marketplace,
  });

  const patch = patchFromCart(run, cart);
  if (Object.keys(patch).length === 0) return run;
  return StatusModel.updateRun(run.id, patch);
}

/** Bulk backfill for queue Status column. */
export async function backfillStatusFromCartBulk(orderIds = []) {
  const ids = [...new Set((orderIds || []).map((id) => String(id || '').trim()).filter(Boolean))].slice(
    0,
    500
  );
  if (ids.length === 0) return {};

  const [statusRows, cartRows] = await Promise.all([
    StatusModel.findLatestByOrderIds(ids),
    AddToCartOrderModel.findByOrderIds(ids),
  ]);

  const statusById = new Map(statusRows.map((r) => [r.orderId, r]));
  const cartById = new Map(cartRows.map((r) => [r.orderId, r]));
  const out = {};

  for (const id of ids) {
    const cart = cartById.get(id);
    let run = statusById.get(id) || null;

    if (cart && cartNeedsBackfill(cart)) {
      if (!run) {
        run = await ensureStatusRun({
          orderId: id,
          brand: cart.brand,
          marketplace: cart.marketplace,
        });
      }
      const patch = patchFromCart(run, cart);
      if (Object.keys(patch).length > 0) {
        run = await StatusModel.updateRun(run.id, patch);
      }
    }

    if (run) out[id] = run;
  }

  return out;
}

/** Map logical step → Prisma Status column */
export function stepField(step) {
  const map = {
    addToCart: 'addToCartStatus',
    placeOrder: 'placeOrderStatus',
    downloadPurchaseOrderDoc: 'downloadPurchaseOrderDocStatus',
    downloadDocs: 'downloadDocsStatus',
    addToQueue: 'addToQueueStatus',
  };
  return map[step];
}

export async function setStep(runId, step, status, extra = {}) {
  const field = stepField(step);
  const data = { ...extra };
  if (field) data[field] = status;
  return StatusModel.updateRun(runId, data);
}

export async function markFailed(runId, step, message) {
  const field = stepField(step);
  const data = {
    success: false,
    errorStep: step,
    errorMessage: message || 'Failed',
  };
  if (field) data[field] = 'failed';
  return StatusModel.updateRun(runId, data);
}

/**
 * Reuse latest Status row for this orderId, or create one.
 * Vendor actions (cart / place / PDF) share the same row so the UI checklist fills in.
 */
export async function ensureStatusRun({
  orderId,
  brand,
  marketplace,
  userId = null,
  userEmail = null,
}) {
  const id = String(orderId || '').trim();
  if (!id) {
    const err = new Error('orderId required for Status run');
    err.status = 400;
    throw err;
  }
  const latest = await StatusModel.findLatestByOrderId(id);
  if (latest) return latest;
  return StatusModel.createRun({
    orderId: id,
    brand: String(brand || 'Homelegance').trim() || 'Homelegance',
    marketplace: String(marketplace || 'GIGA').trim() || 'GIGA',
    userId,
    userEmail,
  });
}

export default {
  stepField,
  setStep,
  markFailed,
  ensureStatusRun,
  backfillStatusFromCart,
  backfillStatusFromCartBulk,
};
