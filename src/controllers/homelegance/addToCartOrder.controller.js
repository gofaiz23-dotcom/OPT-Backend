import AddToCartOrderModel from '../../models/homelegance/addToCartOrder.model.js';
import { resolveQueueJobPayload } from '../../models/homelegance/orderQueue.model.js';
import { mergeCartIntoOrderJson } from '../../utils/homelegance/mergeCartIntoOrderJson.js';
import { closeBrowserSession, runStep1Login } from '../../services/homelegance/step_1_login.service.js';
import { runStep2SearchProduct } from '../../services/homelegance/step_2_search_product.service.js';
import { runStep3AddToCart } from '../../services/homelegance/step_3_add_to_cart.service.js';
import {
  resolvePurchaseOrder,
  runFetchSalesOrderPdf,
  runStep4Checkout,
} from '../../services/homelegance/step_4_checkout.service.js';
import {
  ACTION_ADD_TO_CART,
  ACTION_FETCH_PDF,
  ACTION_PLACE_ORDER,
  isOrderJobLocked,
  MAX_AUTOMATE_ORDERS,
  normalizeActions,
  queueAutomateJob,
  tryLockOrderJob,
  unlockOrderJob,
} from '../../services/homelegance/automate/index.js';

/** orderId → { dryRun, action, stopBeforeConfirm, listingJson, orderJson, brand, marketplace } */
const jobOptions = new Map();

/** Minimal body: orderId required; brand/marketplace default; order/listing loaded from order_queue. */
function validatePayload(body) {
  const errors = [];
  if (!body?.orderId || !String(body.orderId).trim()) errors.push('orderId is required');
  if (body?.action != null) {
    const a = String(body.action).trim();
    if (a !== 'add_to_cart' && a !== 'place_order') {
      errors.push('action must be add_to_cart or place_order');
    }
  }
  return errors;
}

function denormFromQueuePayload(payload) {
  const d = payload?.denorm || {};
  const fromOrder = AddToCartOrderModel.extractDenormFromOrderJson(payload?.orderJson);
  return {
    mpn: d.mpn ?? fromOrder.mpn ?? null,
    sku: d.sku ?? fromOrder.sku ?? null,
    accountId: d.accountId ?? fromOrder.accountId ?? payload?.accountId ?? null,
    shipTypes: d.shipTypes ?? fromOrder.shipTypes ?? null,
    packType: d.packType ?? fromOrder.packType ?? null,
    isCombo: d.isCombo != null ? Boolean(d.isCombo) : Boolean(fromOrder.isCombo),
    warehouses:
      Array.isArray(d.warehouses) && d.warehouses.length
        ? d.warehouses
        : fromOrder.warehouses || [],
    carriers:
      Array.isArray(d.carriers) && d.carriers.length ? d.carriers : fromOrder.carriers || [],
    trackingNumbers:
      Array.isArray(d.trackingNumbers) && d.trackingNumbers.length
        ? d.trackingNumbers
        : fromOrder.trackingNumbers || [],
  };
}

function resolveAction(raw) {
  return String(raw || '').trim() === 'place_order' ? 'place_order' : 'add_to_cart';
}

function actionBlobFromResult(result) {
  return {
    success: Boolean(result.success),
    action: result.action || null,
    dryRun: Boolean(result.dryRun),
    status: result.status || null,
    errorMessage: result.errorMessage || null,
    cartItems: result.cartItems || [],
    steps: result.steps || [],
    checkout: result.checkout || null,
    orderNo:
      result.orderJson?.orderNo ||
      result.orderJson?.order_no ||
      null,
    addToCart: result.orderJson?.addToCart || null,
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
    orderJson,
    checkout: payload.checkout || null,
    dryRun: Boolean(payload.dryRun),
    action: payload.action || 'add_to_cart',
    steps: payload.steps || [],
  };
}

/** Run step_1 → step_2 → step_3 → (optional) step_4 */
async function runSteps(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const action = opts.action === 'place_order' ? 'place_order' : 'add_to_cart';
  const doCheckout = action === 'place_order';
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
  console.log(
    `[Homelegance] step2 products=${step2.products?.length || 0} success=${step2.success} error=${step2.error || '-'}`
  );

  const foundProducts = (step2.products || []).filter((p) => p.status === 'found' && p.subSku);
  if (!step2.products?.length || !foundProducts.length) {
    if (!dryRun) await closeBrowserSession();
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
  console.log(
    `[Homelegance] step3 cartItems=${step3.cartItems?.length || 0} success=${step3.success} error=${step3.error || '-'}`
  );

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

  if (!dryRun && !stopBeforeConfirm) {
    await closeBrowserSession();
  } else if (!dryRun && stopBeforeConfirm) {
    console.log('[Homelegance] rehearsal — browser stays open (~90s) then closes');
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
    addedToCart: allAdded,
    status,
    errorMessage:
      allAdded && checkoutOk
        ? null
        : step4?.error || step3.error || step2.error || 'Steps incomplete',
    checkout: step4?.checkout || null,
  });
}

async function persistJobResult(orderId, action, result) {
  const blob = actionBlobFromResult(result);
  const denorm = AddToCartOrderModel.extractDenormFromOrderJson(result.orderJson);

  if (action === 'place_order') {
    const placeOk = result.status === 'order_placed' || result.status === 'rehearsal_ok';
    const cartOk = Boolean(result.addedToCart) || placeOk;
    const placeFailed = !placeOk;

    // Mid-fail: cart may have succeeded while checkout failed — keep both.
    if (cartOk) {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: 'add_to_cart',
        status: 'success',
        errorMessage: null,
        json: {
          success: true,
          action: 'add_to_cart',
          cartItems: result.cartItems || [],
          addToCart: result.orderJson?.addToCart || null,
          steps: (result.steps || []).filter((s) => Number(s?.step) <= 3),
          updatedAt: new Date().toISOString(),
        },
        denorm,
      });
    } else {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: 'add_to_cart',
        status: 'failed',
        errorMessage: result.errorMessage || 'Add to cart failed during place_order',
        json: blob,
        denorm,
      });
    }

    await AddToCartOrderModel.markActionResult(orderId, {
      action: 'place_order',
      status: placeOk ? 'success' : 'failed',
      errorMessage: placeFailed ? result.errorMessage || 'Place order failed' : null,
      json: blob,
      denorm,
    });
    return;
  }

  const cartOk =
    result.status === 'cart_ready' ||
    result.status === 'dry_run_ok' ||
    (result.addedToCart && result.status !== 'failed' && result.status !== 'partial');

  await AddToCartOrderModel.markActionResult(orderId, {
    action: 'add_to_cart',
    status: cartOk ? 'success' : 'failed',
    errorMessage: cartOk ? null : result.errorMessage || 'Add to cart failed',
    json: blob,
    denorm,
  });
}

async function processJob(orderId) {
  // Lock already held when job was queued
  const opts = jobOptions.has(orderId)
    ? jobOptions.get(orderId)
    : { dryRun: true, action: 'add_to_cart', stopBeforeConfirm: false };
  jobOptions.delete(orderId);

  const dryRun = Boolean(opts.dryRun);
  const action = resolveAction(opts.action);
  const stopBeforeConfirm = Boolean(opts.stopBeforeConfirm);

  try {
    const row = await AddToCartOrderModel.findByOrderId(orderId);
    if (!row) return;

    const listingJson = opts.listingJson;
    const orderJson = opts.orderJson;
    if (!listingJson || !orderJson) {
      await AddToCartOrderModel.markActionResult(orderId, {
        action,
        status: 'failed',
        errorMessage: 'Missing listingJson/orderJson in job options (pass on each request)',
        json: { success: false, error: 'missing_request_payload' },
      });
      return;
    }

    await AddToCartOrderModel.markActionRunning(orderId, action, opts.actor || null);

    const result = await runSteps({
      orderJson,
      listingJson,
      brand: opts.brand || row.brand,
      marketplace: opts.marketplace || row.marketplace,
      dryRun,
      action,
      stopBeforeConfirm,
    });

    await persistJobResult(orderId, action, result);
  } catch (error) {
    console.error(`[Homelegance] job failed orderId=${orderId}:`, error);
    try {
      await AddToCartOrderModel.markActionResult(orderId, {
        action,
        status: 'failed',
        errorMessage: error.message || String(error),
        json: {
          success: false,
          action,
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

function addToCartFromRow(row) {
  const fromCart = AddToCartOrderModel.parseJsonField(row?.addToCartJson, null);
  if (fromCart?.addToCart) return fromCart.addToCart;
  if (fromCart?.cartItems) {
    return {
      items: fromCart.cartItems,
      status: fromCart.status || null,
      updatedAt: fromCart.updatedAt || null,
    };
  }
  const fromPlace = AddToCartOrderModel.parseJsonField(row?.placeOrderJson, null);
  if (fromPlace?.addToCart) return fromPlace.addToCart;
  return null;
}

/** Minimal row for list table — no big TEXT JSON blobs. */
function serializeCartRowMinimal(data) {
  const legacyStatus = AddToCartOrderModel.deriveLegacyStatus(data);
  return {
    orderId: data.orderId,
    brand: data.brand,
    marketplace: data.marketplace,
    mpn: data.mpn,
    sku: data.sku,
    isCombo: Boolean(data.isCombo),
    warehouses: data.warehouses || [],
    carriers: data.carriers || [],
    trackingNumbers: data.trackingNumbers || [],
    currentAction: data.currentAction,
    addToCartStatus: data.addToCartStatus,
    placeOrderStatus: data.placeOrderStatus,
    fetchPdfStatus: data.fetchPdfStatus,
    addedToCart: data.addToCartStatus === 'success',
    status: legacyStatus,
    errorMessage: data.errorMessage,
    userId: data.userId ?? null,
    userEmail: data.userEmail ?? null,
    userName: data.userName ?? null,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

/** Full row for GET by orderId / job responses. */
function serializeCartRow(data) {
  const legacyStatus = AddToCartOrderModel.deriveLegacyStatus(data);
  const cartItems =
    AddToCartOrderModel.parseJsonField(data.addToCartJson, null)?.cartItems ||
    AddToCartOrderModel.parseJsonField(data.placeOrderJson, null)?.cartItems ||
    [];
  const hl = homeleganceOrderFromRow(data);
  const addToCart = addToCartFromRow(data);

  return {
    ...serializeCartRowMinimal(data),
    status: legacyStatus,
    addToCartJson: AddToCartOrderModel.parseJsonField(data.addToCartJson, null),
    placeOrderJson: AddToCartOrderModel.parseJsonField(data.placeOrderJson, null),
    fetchPdfJson: AddToCartOrderModel.parseJsonField(data.fetchPdfJson, null),
    cartItems,
    listingJson: null,
    orderJson: {
      orderNo: data.orderId,
      homeleganceOrder: hl,
      addToCart,
    },
  };
}

/** GET /api/homelegance/add-to-cart — paginated list + filters */
export async function listCartOrders(req, res) {
  try {
    const query = req.query || {};
    let addedToCart;
    if (query.addedToCart === 'true' || query.addedToCart === true) addedToCart = true;
    if (query.addedToCart === 'false' || query.addedToCart === false) addedToCart = false;

    let isCombo;
    if (query.isCombo === 'true' || query.isCombo === true) isCombo = true;
    if (query.isCombo === 'false' || query.isCombo === false) isCombo = false;

    const { rows, total, page, limit, totalPages } = await AddToCartOrderModel.list({
      orderId: query.orderId,
      marketplace: query.marketplace,
      brand: query.brand,
      mpn: query.mpn,
      sku: query.sku,
      isCombo,
      warehouse: query.warehouse,
      carrier: query.carrier,
      trackingNumber: query.trackingNumber || query.tracking,
      currentAction: query.currentAction,
      addToCartStatus: query.addToCartStatus,
      placeOrderStatus: query.placeOrderStatus,
      fetchPdfStatus: query.fetchPdfStatus,
      addedToCart,
      status: query.status,
      page: query.page,
      limit: query.limit || query.take,
      skip: query.skip || query.offset,
    });

    return res.json({
      success: true,
      total,
      page,
      limit,
      totalPages,
      data: rows.map((r) => serializeCartRowMinimal(r)),
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to list cart orders',
      code: error.code || 'LIST_CART_ERROR',
    });
  }
}

/** DELETE /api/homelegance/add-to-cart?startDate=&endDate= — SUPER_ADMIN only */
export async function deleteCartOrdersByDateRange(req, res) {
  try {
    const startDate = String(req.query.startDate || req.query.start_date || '').trim();
    const endDate = String(req.query.endDate || req.query.end_date || '').trim();
    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        error: 'startDate and endDate are required (YYYY-MM-DD)',
        code: 'VALIDATION_ERROR',
      });
    }

    const result = await AddToCartOrderModel.deleteByCreatedAtRange(startDate, endDate);
    return res.json({
      success: true,
      deleted: result.count,
      startDate: result.startDate,
      endDate: result.endDate,
      message: `Deleted ${result.count} AddToCartOrder row(s)`,
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to delete by date range',
      code: error.code || 'DELETE_BY_DATE_ERROR',
    });
  }
}

/** GET /api/homelegance/add-to-cart/:orderId */
export async function getCartStatus(req, res) {
  try {
    const { orderId } = req.params;
    const data = await AddToCartOrderModel.findByOrderId(orderId);
    if (!data) {
      return res.status(404).json({
        success: false,
        error: 'AddToCartOrder not found',
        code: 'NOT_FOUND',
      });
    }
    return res.json({
      success: true,
      data: serializeCartRow(data),
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to get cart status',
      code: error.code || 'GET_CART_ERROR',
    });
  }
}

export async function addToCart(req, res) {
  try {
    const body = req.body || {};
    const errors = validatePayload(body);
    if (errors.length) {
      return res.status(400).json({
        success: false,
        error: errors.join('; '),
        code: 'VALIDATION_ERROR',
      });
    }

    const orderId = String(body.orderId).trim();
    const existing = await AddToCartOrderModel.findByOrderId(orderId);

    const actionPeek = resolveAction(body.action);
    const isRunning =
      isOrderJobLocked(orderId) ||
      existing?.addToCartStatus === 'running' ||
      existing?.placeOrderStatus === 'running' ||
      existing?.fetchPdfStatus === 'running';

    if (isRunning) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'This order is already running for another user/request. Wait until it finishes.',
        data: existing ? serializeCartRow(existing) : existing,
      });
    }

    if (existing?.placeOrderStatus === 'success' && !body.force) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Homelegance order already placed. Pass force=true to re-run.',
        data: serializeCartRow(existing),
      });
    }

    if (
      existing?.addToCartStatus === 'success' &&
      actionPeek === 'add_to_cart' &&
      !body.force
    ) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Already added to cart. Pass force=true to re-run, or action=place_order to checkout.',
        data: serializeCartRow(existing),
      });
    }

    const stopBeforeConfirm =
      body.stopBeforeConfirm === true ||
      body.stopBeforeConfirm === 'true' ||
      body.rehearsal === true ||
      body.rehearsal === 'true';
    let dryRun = body.dryRun === false || body.dryRun === 'false' ? false : true;
    if (stopBeforeConfirm) dryRun = false;
    const action = stopBeforeConfirm ? 'place_order' : actionPeek;

    const actor = AddToCartOrderModel.actorFromReqUser(req.user);
    const brand = String(body.brand || 'Homelegance').trim() || 'Homelegance';
    const marketplace = String(body.marketplace || 'Giga').trim() || 'Giga';

    // Load orderJson + listingJson from order_queue (body overrides optional)
    const queuePayload = await resolveQueueJobPayload({
      orderId,
      brand,
      marketplace,
      orderJsonOverride:
        body.orderJson && typeof body.orderJson === 'object' ? body.orderJson : null,
      listingJsonOverride:
        body.listingJson && typeof body.listingJson === 'object' ? body.listingJson : null,
    });
    const denorm = denormFromQueuePayload(queuePayload);

    const previousActionStatus =
      action === 'place_order'
        ? existing?.placeOrderStatus || null
        : existing?.addToCartStatus || null;
    const retriedAfterFail = String(previousActionStatus || '').toLowerCase() === 'failed';

    const row = await AddToCartOrderModel.upsertPending({
      orderId,
      brand: queuePayload.brand,
      marketplace: queuePayload.marketplace,
      orderJson: queuePayload.orderJson,
      denorm,
      resetActionStatuses: false,
      actor,
    });

    // Same orderId — block multi-user / double start (memory + DB)
    if (!tryLockOrderJob(orderId)) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'This order is already running for another user/request. Wait until it finishes.',
        data: serializeCartRow(row),
      });
    }

    const claim = await AddToCartOrderModel.tryClaimOrderJob(orderId, action, actor);
    if (!claim.claimed) {
      unlockOrderJob(orderId);
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'This order is already running for another user/request. Wait until it finishes.',
        data: claim.row ? serializeCartRow(claim.row) : serializeCartRow(row),
      });
    }

    jobOptions.set(orderId, {
      dryRun,
      action,
      stopBeforeConfirm,
      listingJson: queuePayload.listingJson,
      orderJson: queuePayload.orderJson,
      brand: queuePayload.brand,
      marketplace: queuePayload.marketplace,
      actor,
    });

    setImmediate(() => {
      processJob(orderId).catch((e) => {
        console.error(`[Homelegance] unhandled job error ${orderId}:`, e);
        unlockOrderJob(orderId);
      });
    });

    const actionLabel = stopBeforeConfirm
      ? 'Rehearsal (browser open — stop before Confirm Order)'
      : action === 'place_order'
        ? 'Place order'
        : 'Add to cart only';

    const baseMsg = dryRun
      ? `Dry-run queued — ${actionLabel}`
      : `Live job started — ${actionLabel}`;
    const message = retriedAfterFail
      ? `Re-run after previous failure — ${baseMsg}. Final success/fail will update this order.`
      : `${baseMsg}. Final success/fail will update this order.`;

    const fresh = await AddToCartOrderModel.findByOrderId(orderId).catch(() => row);

    return res.status(202).json({
      success: true,
      queued: true,
      dryRun,
      action,
      retriedAfterFail,
      previousActionStatus: previousActionStatus || null,
      message,
      data: serializeCartRow(fresh || row),
    });
  } catch (error) {
    console.error('[Homelegance] addToCart error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to start add-to-cart',
      code: error.code || 'ADD_TO_CART_ERROR',
    });
  }
}

/**
 * POST /api/homelegance/add-to-cart/:orderId/fetch-pdf
 * Login to Shop LA → Open Orders → search Purchase Order # → Save as PDF → stream file.
 */
export async function fetchOrderPdf(req, res) {
  try {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'orderId required', code: 'VALIDATION_ERROR' });
    }

    const body = req.body || {};
    const marketplace = String(body.marketplace || 'Giga').trim() || 'Giga';
    const brand = String(body.brand || 'Homelegance').trim() || 'Homelegance';

    const actor = AddToCartOrderModel.actorFromReqUser(req.user);
    let queuePayload = null;
    try {
      queuePayload = await resolveQueueJobPayload({
        orderId,
        brand,
        marketplace,
        orderJsonOverride:
          body.orderJson && typeof body.orderJson === 'object' ? body.orderJson : null,
        listingJsonOverride:
          body.listingJson && typeof body.listingJson === 'object' ? body.listingJson : null,
      });
    } catch (queueErr) {
      if (queueErr?.status === 404 && body.orderJson && typeof body.orderJson === 'object') {
        queuePayload = {
          orderId,
          brand,
          marketplace,
          orderJson: body.orderJson,
          listingJson: body.listingJson || { brand },
          denorm: AddToCartOrderModel.extractDenormFromOrderJson(body.orderJson),
        };
      } else {
        throw queueErr;
      }
    }

    const orderJson = queuePayload.orderJson || { orderNo: orderId };
    if (!orderJson.orderNo && !orderJson.order_no) orderJson.orderNo = orderId;

    let row = null;
    let previousPdfStatus = null;
    let retriedAfterFail = false;
    try {
      row = await AddToCartOrderModel.findByOrderId(orderId);
      previousPdfStatus = row?.fetchPdfStatus || null;
      retriedAfterFail = String(previousPdfStatus || '').toLowerCase() === 'failed';
      if (!row) {
        row = await AddToCartOrderModel.upsertPending({
          orderId,
          brand: queuePayload.brand,
          marketplace: queuePayload.marketplace,
          orderJson,
          denorm: denormFromQueuePayload(queuePayload),
          actor,
        });
      }
    } catch (dbErr) {
      console.warn(
        '[Homelegance] DB unavailable for fetch-pdf — continuing with queue/body orderJson:',
        dbErr?.message || dbErr
      );
    }

    const placeBlob = AddToCartOrderModel.parseJsonField(row?.placeOrderJson, null);
    const pdfBlob = AddToCartOrderModel.parseJsonField(row?.fetchPdfJson, null);
    const orderJsonForPo = {
      ...orderJson,
      homeleganceOrder:
        placeBlob?.homeleganceOrder ||
        pdfBlob?.homeleganceOrder ||
        pdfBlob ||
        orderJson.homeleganceOrder ||
        null,
    };

    const purchaseOrder = resolvePurchaseOrder(
      orderJsonForPo,
      (row && row.marketplace) || marketplace,
      body.purchaseOrder || body.po
    );

    if (isOrderJobLocked(orderId)) {
      return res.status(409).json({
        success: false,
        error: 'This order is already running for another user/request. Wait until it finishes.',
        code: 'JOB_IN_PROGRESS',
      });
    }

    if (!tryLockOrderJob(orderId)) {
      return res.status(409).json({
        success: false,
        error: 'This order is already running for another user/request. Wait until it finishes.',
        code: 'JOB_IN_PROGRESS',
      });
    }

    if (row) {
      const claim = await AddToCartOrderModel.tryClaimOrderJob(orderId, 'fetch_pdf', actor);
      if (!claim.claimed) {
        unlockOrderJob(orderId);
        return res.status(409).json({
          success: false,
          error: 'This order is already running for another user/request. Wait until it finishes.',
          code: 'JOB_IN_PROGRESS',
        });
      }
    }

    let fetchResult;
    try {
      fetchResult = await runFetchSalesOrderPdf({
        orderId,
        brand: brand || 'Homelegance',
        orderJson: orderJsonForPo,
        marketplace: (row && row.marketplace) || marketplace,
        purchaseOrder,
      });
    } finally {
      unlockOrderJob(orderId);
    }

    if (!fetchResult.success || !fetchResult.pdfDocs?.length) {
      const failPayload = {
        success: false,
        purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
        salesOrder: fetchResult.salesOrder || null,
        error: fetchResult.error || 'PDF not found for this Purchase Order #',
        updatedAt: new Date().toISOString(),
      };
      try {
        if (row) {
          await AddToCartOrderModel.markActionResult(orderId, {
            action: 'fetch_pdf',
            status: 'failed',
            errorMessage: failPayload.error,
            json: failPayload,
          });
        }
      } catch (_) {
        /* ignore */
      }
      return res.status(404).json({
        success: false,
        error: failPayload.error,
        code: 'PDF_FETCH_FAILED',
        purchaseOrder: failPayload.purchaseOrder,
        salesOrder: failPayload.salesOrder,
        retriedAfterFail,
        previousActionStatus: previousPdfStatus,
        message: retriedAfterFail
          ? `Re-run after previous PDF failure — still failed: ${failPayload.error}`
          : failPayload.error,
      });
    }

    const pdfDocsRaw = fetchResult.pdfDocs || [];
    const responseBuffer = pdfDocsRaw[0]?._buffer || null;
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

    try {
      await AddToCartOrderModel.markActionResult(orderId, {
        action: 'fetch_pdf',
        status: 'success',
        errorMessage: null,
        json: fetchPdfPayload,
        denorm: AddToCartOrderModel.extractDenormFromOrderJson(orderJson),
      });
    } catch (dbSaveErr) {
      console.warn(
        '[Homelegance] PDF uploaded but DB save failed:',
        dbSaveErr?.message || dbSaveErr
      );
    }

    const fileName = pdfDocs[0]?.fileName || `${orderId}-homelegance.pdf`;
    const s3Url = pdfDocs[0]?.url || null;
    return res.json({
      success: true,
      fileName,
      url: s3Url,
      relativePath: pdfDocs[0]?.relativePath || null,
      s3Key: pdfDocs[0]?.s3Key || null,
      purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
      salesOrder: fetchResult.salesOrder || null,
      bytes: responseBuffer?.length || null,
      retriedAfterFail,
      previousActionStatus: previousPdfStatus,
      message: retriedAfterFail
        ? 'Re-run after previous PDF failure — now success (stored in S3)'
        : 'Sales order PDF stored in S3',
    });
  } catch (error) {
    console.error('[Homelegance] fetchOrderPdf error:', error);
    try {
      const orderId = String(req.params.orderId || '').trim();
      if (orderId) {
        await AddToCartOrderModel.markActionResult(orderId, {
          action: 'fetch_pdf',
          status: 'failed',
          errorMessage: error.message || String(error),
          json: {
            success: false,
            error: error.message || String(error),
            updatedAt: new Date().toISOString(),
          },
        });
      }
    } catch (_) {
      /* ignore */
    }
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to fetch PDF',
      code: error.code || 'PDF_FETCH_ERROR',
      message: error.message || 'Failed to fetch PDF',
    });
  }
}

/**
 * Enqueue one order for automate (bg). Returns per-order result.
 */
async function enqueueOneAutomateOrder({
  orderId,
  actions,
  force,
  dryRun,
  stopBeforeConfirm,
  actor,
  brand,
  marketplace,
  purchaseOrder,
  orderJsonOverride,
  listingJsonOverride,
}) {
  const existing = await AddToCartOrderModel.findByOrderId(orderId);

  const isRunning =
    isOrderJobLocked(orderId) ||
    existing?.addToCartStatus === 'running' ||
    existing?.placeOrderStatus === 'running' ||
    existing?.fetchPdfStatus === 'running';

  if (isRunning) {
    return {
      orderId,
      queued: false,
      reason: 'already_running',
      message: 'Already running — skipped',
      data: existing ? serializeCartRow(existing) : null,
    };
  }

  let runActions = [...actions];
  if (!force && existing) {
    if (runActions.includes(ACTION_PLACE_ORDER) && existing.placeOrderStatus === 'success') {
      runActions = runActions.filter((a) => a !== ACTION_PLACE_ORDER);
    }
    if (runActions.includes(ACTION_ADD_TO_CART) && existing.addToCartStatus === 'success') {
      runActions = runActions.filter((a) => a !== ACTION_ADD_TO_CART);
    }
    if (runActions.includes(ACTION_FETCH_PDF) && existing.fetchPdfStatus === 'success') {
      runActions = runActions.filter((a) => a !== ACTION_FETCH_PDF);
    }
  }

  if (!runActions.length) {
    return {
      orderId,
      queued: false,
      reason: 'already_done',
      message: 'Selected actions already succeeded',
      data: existing ? serializeCartRow(existing) : null,
    };
  }

  let orderDryRun = dryRun;
  if (runActions.length === 1 && runActions[0] === ACTION_FETCH_PDF) orderDryRun = false;

  let queuePayload;
  try {
    queuePayload = await resolveQueueJobPayload({
      orderId,
      brand,
      marketplace,
      orderJsonOverride,
      listingJsonOverride,
    });
  } catch (queueErr) {
    if (
      runActions.length === 1 &&
      runActions[0] === ACTION_FETCH_PDF &&
      orderJsonOverride
    ) {
      queuePayload = {
        orderId,
        brand,
        marketplace,
        orderJson: orderJsonOverride,
        listingJson: listingJsonOverride || { brand },
        denorm: AddToCartOrderModel.extractDenormFromOrderJson(orderJsonOverride),
      };
    } else {
      return {
        orderId,
        queued: false,
        reason: 'queue_load_failed',
        message: queueErr.message || 'Failed to load order_queue',
        data: null,
      };
    }
  }

  const denorm = denormFromQueuePayload(queuePayload);
  const row = await AddToCartOrderModel.upsertPending({
    orderId,
    brand: queuePayload.brand,
    marketplace: queuePayload.marketplace,
    orderJson: queuePayload.orderJson || { orderNo: orderId },
    denorm,
    resetActionStatuses: false,
    actor,
  });

  // Memory lock = reserved for serial browser queue (same orderId can't double-queue).
  // DB "running" is set later when this order's turn starts (browser one-at-a-time).
  if (!tryLockOrderJob(orderId)) {
    return {
      orderId,
      queued: false,
      reason: 'already_running',
      message: 'Already queued/running — skipped',
      data: serializeCartRow(row),
    };
  }

  const queued = queueAutomateJob({
    orderId,
    actions: runActions,
    dryRun: orderDryRun,
    stopBeforeConfirm,
    listingJson: queuePayload.listingJson,
    orderJson: queuePayload.orderJson || { orderNo: orderId },
    brand: queuePayload.brand,
    marketplace: queuePayload.marketplace,
    actor,
    purchaseOrder: purchaseOrder || null,
    lockAlreadyHeld: true,
  });

  if (!queued.queued) {
    unlockOrderJob(orderId);
    return {
      orderId,
      queued: false,
      reason: 'already_running',
      message: 'Already queued/running — skipped',
      data: serializeCartRow(row),
    };
  }

  const fresh = await AddToCartOrderModel.findByOrderId(orderId).catch(() => row);
  return {
    orderId,
    queued: true,
    actions: runActions,
    reason: null,
    message: 'Queued in background (browser runs one order at a time)',
    data: serializeCartRow(fresh || row),
  };
}

/**
 * POST /api/homelegance/add-to-cart/automate
 * Single or batch (max 100), all bg:
 *   { orderId } OR { orderIds: string[] }
 *   { actions: ['add_to_cart'|'place_order'|'fetch_pdf'], force?, dryRun? }
 */
export async function runAutomate(req, res) {
  try {
    const body = req.body || {};
    const actions = normalizeActions(body);

    if (!actions.length) {
      return res.status(400).json({
        success: false,
        error:
          'actions required — e.g. actions: ["add_to_cart","place_order","fetch_pdf"]',
        code: 'VALIDATION_ERROR',
      });
    }

    const rawIds = [];
    if (Array.isArray(body.orderIds)) {
      for (const v of body.orderIds) {
        const id = String(v || '').trim();
        if (id) rawIds.push(id);
      }
    }
    const single = String(body.orderId || '').trim();
    if (single) rawIds.push(single);

    // unique, preserve order
    const seen = new Set();
    const orderIds = [];
    for (const id of rawIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      orderIds.push(id);
    }

    if (!orderIds.length) {
      return res.status(400).json({
        success: false,
        error: 'orderId or orderIds required',
        code: 'VALIDATION_ERROR',
      });
    }

    if (orderIds.length > MAX_AUTOMATE_ORDERS) {
      return res.status(400).json({
        success: false,
        error: `Max ${MAX_AUTOMATE_ORDERS} orders per request (got ${orderIds.length})`,
        code: 'VALIDATION_ERROR',
      });
    }

    const force = body.force === true || body.force === 'true';
    const stopBeforeConfirm =
      body.stopBeforeConfirm === true ||
      body.stopBeforeConfirm === 'true' ||
      body.rehearsal === true ||
      body.rehearsal === 'true';
    let dryRun = body.dryRun === false || body.dryRun === 'false' ? false : true;
    if (stopBeforeConfirm) dryRun = false;

    const actor = AddToCartOrderModel.actorFromReqUser(req.user);
    const brand = String(body.brand || 'Homelegance').trim() || 'Homelegance';
    const marketplace = String(body.marketplace || 'Giga').trim() || 'Giga';
    const purchaseOrder = body.purchaseOrder || body.po || null;
    const orderJsonOverride =
      body.orderJson && typeof body.orderJson === 'object' ? body.orderJson : null;
    const listingJsonOverride =
      body.listingJson && typeof body.listingJson === 'object' ? body.listingJson : null;

    const results = [];
    for (const orderId of orderIds) {
      // Single-order body overrides only apply when one id
      const oj = orderIds.length === 1 ? orderJsonOverride : null;
      const lj = orderIds.length === 1 ? listingJsonOverride : null;
      // eslint-disable-next-line no-await-in-loop
      const one = await enqueueOneAutomateOrder({
        orderId,
        actions,
        force,
        dryRun,
        stopBeforeConfirm,
        actor,
        brand,
        marketplace,
        purchaseOrder,
        orderJsonOverride: oj,
        listingJsonOverride: lj,
      });
      results.push(one);
    }

    const queuedList = results.filter((r) => r.queued);
    const skipped = results.filter((r) => !r.queued);
    const labels = actions.map((a) =>
      a === ACTION_PLACE_ORDER
        ? 'Place order'
        : a === ACTION_FETCH_PDF
          ? 'Fetch PDF'
          : 'Add to cart'
    );

    const message =
      orderIds.length === 1
        ? queuedList.length
          ? `Live job queued — ${labels.join(' → ')}. Runs in background.`
          : skipped[0]?.message || 'Not queued'
        : `Queued ${queuedList.length}/${orderIds.length} orders in background (max ${MAX_AUTOMATE_ORDERS}; serial browser). Skipped ${skipped.length}.`;

    return res.status(202).json({
      success: true,
      queued: queuedList.length > 0,
      dryRun,
      actions,
      total: orderIds.length,
      queuedCount: queuedList.length,
      skippedCount: skipped.length,
      results,
      message,
      /** single-order compat */
      data: orderIds.length === 1 ? results[0]?.data : undefined,
    });
  } catch (error) {
    console.error('[Homelegance] runAutomate error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to start automate job',
      code: error.code || 'AUTOMATE_ERROR',
    });
  }
}
