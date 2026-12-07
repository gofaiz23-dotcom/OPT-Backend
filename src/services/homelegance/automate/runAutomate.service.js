/**
 * One job: run selected Homelegance actions (add_to_cart / place_order / fetch_pdf).
 * Minimal input: orderId + actions; order/listing loaded from order_queue.
 */
import AddToCartOrderModel from '../../../models/homelegance/addToCartOrder.model.js';
import { mergeCartIntoOrderJson } from '../../../utils/homelegance/mergeCartIntoOrderJson.js';
import { closeBrowserSession, runStep1Login } from '../step_1_login.service.js';
import { runStep2SearchProduct } from '../step_2_search_product.service.js';
import { runStep3AddToCart } from '../step_3_add_to_cart.service.js';
import {
  resolvePurchaseOrder,
  runFetchSalesOrderPdf,
  runStep4Checkout,
} from '../step_4_checkout.service.js';
import {
  ACTION_ADD_TO_CART,
  ACTION_FETCH_PDF,
  ACTION_PLACE_ORDER,
  normalizeActions,
} from './actions.js';
import {
  isOrderJobLocked,
  tryLockOrderJob,
  unlockOrderJob,
} from './orderJobLock.js';

/** orderId → job options */
const jobOptions = new Map();

export function isAutomateRunning(orderId) {
  return isOrderJobLocked(orderId);
}

function resolveCartAction(actions) {
  if (actions.includes(ACTION_PLACE_ORDER)) return ACTION_PLACE_ORDER;
  if (actions.includes(ACTION_ADD_TO_CART)) return ACTION_ADD_TO_CART;
  return null;
}

function actionBlobFromResult(result) {
  const addToCart = result.orderJson?.addToCart || null;
  return {
    success: Boolean(result.success),
    action: result.action || null,
    dryRun: Boolean(result.dryRun),
    status: result.status || null,
    errorMessage: result.errorMessage || null,
    cartItems: result.cartItems || [],
    // Homelegance Create Orders summary bar (UI auto-calc)
    surchargeFee: addToCart?.surchargeFee ?? result.cartSummary?.surchargeFee ?? null,
    totalPrice: addToCart?.totalPrice ?? result.cartSummary?.totalPrice ?? null,
    totalSavings: addToCart?.totalSavings ?? result.cartSummary?.totalSavings ?? null,
    totalCuFt: addToCart?.totalCuFt ?? result.cartSummary?.totalCuFt ?? null,
    totalWeight: addToCart?.totalWeight ?? result.cartSummary?.totalWeight ?? null,
    cartSummary: result.cartSummary || null,
    steps: result.steps || [],
    checkout: result.checkout || null,
    orderNo: result.orderJson?.orderNo || result.orderJson?.order_no || null,
    addToCart,
    homeleganceOrder: result.orderJson?.homeleganceOrder || null,
    updatedAt: new Date().toISOString(),
  };
}

function finalize(payload) {
  const cartItems = payload.cartItems || [];
  const orderJson = mergeCartIntoOrderJson(payload.orderJson, cartItems, {
    addedToCart: payload.addedToCart,
    status: payload.status,
    dryRun: payload.dryRun,
    action: payload.action,
    checkout: payload.checkout || null,
    cartSummary: payload.cartSummary || null,
  });

  return {
    success:
      payload.status === 'cart_ready' ||
      payload.status === 'order_placed' ||
      payload.status === 'rehearsal_ok' ||
      payload.status === 'dry_run_ok',
    addedToCart: Boolean(payload.addedToCart),
    status: payload.status,
    errorMessage: payload.errorMessage || null,
    cartItems,
    cartSummary: payload.cartSummary || null,
    orderJson,
    checkout: payload.checkout || null,
    dryRun: Boolean(payload.dryRun),
    action: payload.action || ACTION_ADD_TO_CART,
    steps: payload.steps || [],
  };
}

/** step_1 → step_2 → step_3 → (optional) step_4 */
async function runCartOrPlace(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const action = opts.action === ACTION_PLACE_ORDER ? ACTION_PLACE_ORDER : ACTION_ADD_TO_CART;
  const doCheckout = action === ACTION_PLACE_ORDER;
  /** When place/cart is followed by fetch_pdf in the same job — keep browser logged in. */
  const keepSessionOpen = Boolean(opts.keepSessionOpen);
  const steps = [];
  const originalOrderJson = opts.orderJson;

  const step1 = await runStep1Login({ dryRun });
  steps.push(step1);
  if (!step1.success) {
    return finalize({
      dryRun,
      action,
      steps,
      orderJson: originalOrderJson,
      cartItems: [],
      addedToCart: false,
      status: 'failed',
      errorMessage: step1.error || 'Step 1 login failed',
    });
  }

  const step2 = await runStep2SearchProduct({
    orderJson: opts.orderJson,
    listingJson: opts.listingJson,
    brand: opts.brand,
    dryRun,
  });
  steps.push(step2);

  const foundProducts = (step2.products || []).filter((p) => p.status === 'found' && p.subSku);
  if (!step2.products?.length || !foundProducts.length) {
    if (!dryRun && !keepSessionOpen) await closeBrowserSession();
    return finalize({
      dryRun,
      action,
      steps,
      orderJson: originalOrderJson,
      cartItems: step2.products || [],
      addedToCart: false,
      status: 'failed',
      errorMessage:
        step2.error ||
        'Step 2: no Homelegance models found (productCounts / MainSkuInventory)',
    });
  }

  const step3 = await runStep3AddToCart({
    products: foundProducts,
    dryRun,
  });
  steps.push(step3);

  const stopBeforeConfirm = Boolean(opts.stopBeforeConfirm);
  let step4 = null;
  if (doCheckout) {
    step4 = await runStep4Checkout({
      cartItems: step3.cartItems,
      dryRun,
      stopBeforeConfirm,
      orderJson: opts.orderJson,
      listingJson: opts.listingJson,
      marketplace: opts.marketplace || 'Giga',
    });
    steps.push(step4);
  } else {
    steps.push({
      step: 4,
      name: 'checkout',
      success: true,
      skipped: true,
      message: 'Skipped — action=add_to_cart only',
    });
  }

  if (!dryRun && keepSessionOpen) {
    // Caller will fetch PDF on the same session — do not login again.
    console.log('[Homelegance] keep browser session open for fetch_pdf');
  } else if (!dryRun && !stopBeforeConfirm) {
    await closeBrowserSession();
  } else if (!dryRun && stopBeforeConfirm) {
    setTimeout(() => {
      closeBrowserSession().catch(() => undefined);
    }, 90000);
  }

  const cartItems = step3.cartItems || [];
  const allAdded =
    !dryRun &&
    cartItems.length > 0 &&
    cartItems.every((i) => i.status === 'added' && i.qtyAdded >= i.qtyRequested);

  let status = 'failed';
  if (dryRun) {
    status = step2.success && step3.success ? 'dry_run_ok' : 'dry_run_partial';
  } else if (allAdded && doCheckout && stopBeforeConfirm && step4?.success) {
    status = 'rehearsal_ok';
  } else if (allAdded && doCheckout && step4?.success) {
    status = 'order_placed';
  } else if (allAdded && !doCheckout) {
    status = 'cart_ready';
  } else if (allAdded && doCheckout && !step4?.success) {
    status = 'cart_ready';
  } else if (cartItems.some((i) => i.qtyAdded > 0)) {
    status = 'partial';
  }

  const checkoutOk = !doCheckout || Boolean(step4?.success);

  return finalize({
    dryRun,
    action,
    steps,
    orderJson: originalOrderJson,
    cartItems,
    cartSummary: step3.cartSummary || null,
    addedToCart: allAdded,
    status,
    errorMessage:
      allAdded && checkoutOk
        ? null
        : step4?.error || step3.error || step2.error || 'Steps incomplete',
    checkout: step4?.checkout || null,
  });
}

async function persistCartOrPlaceResult(orderId, action, result) {
  const blob = actionBlobFromResult(result);
  const denorm = AddToCartOrderModel.extractDenormFromOrderJson(result.orderJson);

  if (action === ACTION_PLACE_ORDER) {
    const placeOk = result.status === 'order_placed' || result.status === 'rehearsal_ok';
    const cartOk = Boolean(result.addedToCart) || placeOk;
    const placeFailed = !placeOk;

    if (cartOk) {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: ACTION_ADD_TO_CART,
        status: 'success',
        errorMessage: null,
        json: {
          success: true,
          action: ACTION_ADD_TO_CART,
          cartItems: result.cartItems || [],
          addToCart: result.orderJson?.addToCart || null,
          steps: (result.steps || []).filter((s) => Number(s?.step) <= 3),
          updatedAt: new Date().toISOString(),
        },
        denorm,
      });
    } else {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: ACTION_ADD_TO_CART,
        status: 'failed',
        errorMessage: result.errorMessage || 'Add to cart failed during place_order',
        json: blob,
        denorm,
      });
    }

    await AddToCartOrderModel.markActionResult(orderId, {
      action: ACTION_PLACE_ORDER,
      status: placeOk ? 'success' : 'failed',
      errorMessage: placeFailed ? result.errorMessage || 'Place order failed' : null,
      json: blob,
      denorm,
    });
    return placeOk;
  }

  const cartOk =
    result.status === 'cart_ready' ||
    result.status === 'dry_run_ok' ||
    (result.addedToCart && result.status !== 'failed' && result.status !== 'partial');

  await AddToCartOrderModel.markActionResult(orderId, {
    action: ACTION_ADD_TO_CART,
    status: cartOk ? 'success' : 'failed',
    errorMessage: cartOk ? null : result.errorMessage || 'Add to cart failed',
    json: blob,
    denorm,
  });
  return cartOk;
}

function homeleganceOrderFromRow(row) {
  const fromPdf = AddToCartOrderModel.parseJsonField(row?.fetchPdfJson, null);
  if (fromPdf && typeof fromPdf === 'object') {
    if (fromPdf.homeleganceOrder) return fromPdf.homeleganceOrder;
    if (fromPdf.pdfDocs || fromPdf.docUrls || fromPdf.purchaseOrder) return fromPdf;
  }
  const fromPlace = AddToCartOrderModel.parseJsonField(row?.placeOrderJson, null);
  if (fromPlace?.homeleganceOrder) return fromPlace.homeleganceOrder;
  return null;
}

async function runFetchPdfPart(opts) {
  const {
    orderId,
    brand,
    marketplace,
    orderJson,
    actor,
    purchaseOrderOverride,
    reuseSession = false,
  } = opts;

  let row = await AddToCartOrderModel.findByOrderId(orderId);
  const placeBlob = AddToCartOrderModel.parseJsonField(row?.placeOrderJson, null);
  const pdfBlob = AddToCartOrderModel.parseJsonField(row?.fetchPdfJson, null);
  const orderJsonForPo = {
    ...(orderJson || { orderNo: orderId }),
    homeleganceOrder:
      placeBlob?.homeleganceOrder ||
      pdfBlob?.homeleganceOrder ||
      pdfBlob ||
      orderJson?.homeleganceOrder ||
      null,
  };
  if (!orderJsonForPo.orderNo && !orderJsonForPo.order_no) {
    orderJsonForPo.orderNo = orderId;
  }

  const purchaseOrder = resolvePurchaseOrder(
    orderJsonForPo,
    (row && row.marketplace) || marketplace,
    purchaseOrderOverride
  );

  await AddToCartOrderModel.markActionRunning(orderId, ACTION_FETCH_PDF, actor || null);

  const fetchResult = await runFetchSalesOrderPdf({
    orderId,
    brand: brand || 'Homelegance',
    orderJson: orderJsonForPo,
    marketplace: (row && row.marketplace) || marketplace,
    purchaseOrder,
    // Same job as place/cart: reuse login. PDF-only jobs login fresh.
    reuseSession: Boolean(reuseSession),
  });

  if (!fetchResult.success || !fetchResult.pdfDocs?.length) {
    const failPayload = {
      success: false,
      purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
      salesOrder: fetchResult.salesOrder || null,
      error: fetchResult.error || 'PDF not found for this Purchase Order #',
      updatedAt: new Date().toISOString(),
    };
    await AddToCartOrderModel.markActionResult(orderId, {
      action: ACTION_FETCH_PDF,
      status: 'failed',
      errorMessage: failPayload.error,
      json: failPayload,
    });
    return { success: false, ...failPayload };
  }

  const pdfDocsRaw = fetchResult.pdfDocs || [];
  const pdfDocs = pdfDocsRaw.map((d) => {
    const { _buffer, filePath, ...rest } = d || {};
    return { ...rest, filePath: null };
  });

  const prevHl = homeleganceOrderFromRow(row) || {};
  const homeleganceOrder = {
    ...prevHl,
    purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
    salesOrder: fetchResult.salesOrder || prevHl.salesOrder || null,
    pdfDocs,
    docUrls: pdfDocs.map((d) => d.url || d.relativePath || d.fileName).filter(Boolean),
    updatedAt: new Date().toISOString(),
  };

  const fetchPdfPayload = {
    success: true,
    purchaseOrder: homeleganceOrder.purchaseOrder,
    salesOrder: homeleganceOrder.salesOrder,
    pdfDocs,
    docUrls: homeleganceOrder.docUrls,
    homeleganceOrder,
    updatedAt: homeleganceOrder.updatedAt,
  };

  await AddToCartOrderModel.markActionResult(orderId, {
    action: ACTION_FETCH_PDF,
    status: 'success',
    errorMessage: null,
    json: fetchPdfPayload,
    denorm: AddToCartOrderModel.extractDenormFromOrderJson(orderJsonForPo),
  });

  return {
    success: true,
    fileName: pdfDocs[0]?.fileName || `${orderId}-homelegance.pdf`,
    url: pdfDocs[0]?.url || null,
    ...fetchPdfPayload,
  };
}

async function processJob(orderId) {
  // Memory lock already held while waiting in serial queue.
  // Mark DB running only when this order's browser turn starts (one-at-a-time).
  const opts = jobOptions.has(orderId)
    ? jobOptions.get(orderId)
    : { dryRun: true, actions: [ACTION_ADD_TO_CART] };
  jobOptions.delete(orderId);

  const actions = normalizeActions({
    actions: opts.actions || [opts.action || ACTION_ADD_TO_CART],
  });
  const dryRun = Boolean(opts.dryRun);
  const stopBeforeConfirm = Boolean(opts.stopBeforeConfirm);
  const cartAction = resolveCartAction(actions);
  const wantPdf = actions.includes(ACTION_FETCH_PDF);
  const firstAction = cartAction || (wantPdf ? ACTION_FETCH_PDF : ACTION_ADD_TO_CART);

  try {
    const row = await AddToCartOrderModel.findByOrderId(orderId);
    if (!row) return;

    // Atomic DB claim at start of browser work (multi-user / multi-instance safety)
    const claim = await AddToCartOrderModel.tryClaimOrderJob(
      orderId,
      firstAction,
      opts.actor || null
    );
    if (!claim.claimed) {
      console.warn(
        `[Homelegance] skip ${orderId} — already running in DB when browser turn started`
      );
      return;
    }

    const listingJson = opts.listingJson;
    const orderJson = opts.orderJson;
    // Place/cart + PDF in one job → one login, then download docs (no re-login).
    const keepSessionForPdf = Boolean(cartAction && wantPdf && !dryRun);

    if (cartAction) {
      if (!listingJson || !orderJson) {
        await AddToCartOrderModel.markActionResult(orderId, {
          action: cartAction,
          status: 'failed',
          errorMessage: 'Missing listingJson/orderJson (load from order_queue failed)',
          json: { success: false, error: 'missing_request_payload' },
        });
        return;
      }

      const result = await runCartOrPlace({
        orderJson,
        listingJson,
        brand: opts.brand || row.brand,
        marketplace: opts.marketplace || row.marketplace,
        dryRun,
        action: cartAction,
        stopBeforeConfirm,
        keepSessionOpen: keepSessionForPdf,
      });

      const ok = await persistCartOrPlaceResult(orderId, cartAction, result);
      if (!ok && wantPdf) {
        console.warn(
          `[Homelegance] skip fetch_pdf — ${cartAction} did not succeed for ${orderId}`
        );
        if (keepSessionForPdf) await closeBrowserSession();
        return;
      }
    }

    if (wantPdf && !dryRun) {
      await runFetchPdfPart({
        orderId,
        brand: opts.brand || row.brand,
        marketplace: opts.marketplace || row.marketplace,
        orderJson: opts.orderJson || { orderNo: orderId },
        actor: opts.actor || null,
        purchaseOrderOverride: opts.purchaseOrder || null,
        reuseSession: keepSessionForPdf,
      });
    }
  } catch (error) {
    console.error(`[Homelegance] automate job failed orderId=${orderId}:`, error);
    const failAction = cartAction || (wantPdf ? ACTION_FETCH_PDF : ACTION_ADD_TO_CART);
    try {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: failAction,
        status: 'failed',
        errorMessage: error.message || String(error),
        json: {
          success: false,
          action: failAction,
          errorMessage: error.message || String(error),
          updatedAt: new Date().toISOString(),
        },
      });
    } catch (e) {
      console.error(`[Homelegance] failed to persist error for ${orderId}:`, e);
    }
  } finally {
    unlockOrderJob(orderId);
  }
}

/** Serial browser queue — many orderIds can be accepted, run one-at-a-time in bg. */
const waitQueue = [];
let workerBusy = false;

async function drainWaitQueue() {
  if (workerBusy) return;
  workerBusy = true;
  try {
    while (waitQueue.length) {
      const id = waitQueue.shift();
      try {
        await processJob(id);
      } catch (e) {
        console.error(`[Homelegance] unhandled automate error ${id}:`, e);
        unlockOrderJob(id);
      }
    }
  } finally {
    workerBusy = false;
    if (waitQueue.length) {
      setImmediate(() => {
        drainWaitQueue().catch(() => undefined);
      });
    }
  }
}

/**
 * Queue one automate job. Returns immediately; browser work runs serially in background.
 * Claims in-process lock immediately so a second user cannot start the same orderId.
 */
export function queueAutomateJob({
  orderId,
  actions,
  dryRun = true,
  stopBeforeConfirm = false,
  listingJson,
  orderJson,
  brand,
  marketplace,
  actor,
  purchaseOrder,
  /** If controller already holds the shared lock */
  lockAlreadyHeld = false,
}) {
  const id = String(orderId || '').trim();
  const normalized = normalizeActions({ actions });
  if (!id) throw Object.assign(new Error('orderId required'), { status: 400 });
  if (!normalized.length) {
    throw Object.assign(new Error('actions required (add_to_cart | place_order | fetch_pdf)'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  if (!lockAlreadyHeld && !tryLockOrderJob(id)) {
    return { queued: false, reason: 'already_running', actions: normalized };
  }
  if (lockAlreadyHeld && !isOrderJobLocked(id)) {
    if (!tryLockOrderJob(id)) {
      return { queued: false, reason: 'already_running', actions: normalized };
    }
  }

  jobOptions.set(id, {
    dryRun,
    actions: normalized,
    stopBeforeConfirm,
    listingJson,
    orderJson,
    brand,
    marketplace,
    actor,
    purchaseOrder,
  });

  waitQueue.push(id);
  setImmediate(() => {
    drainWaitQueue().catch(() => undefined);
  });

  return { queued: true, actions: normalized };
}

export const MAX_AUTOMATE_ORDERS = 100;

export { normalizeActions, ACTION_ADD_TO_CART, ACTION_PLACE_ORDER, ACTION_FETCH_PDF };
