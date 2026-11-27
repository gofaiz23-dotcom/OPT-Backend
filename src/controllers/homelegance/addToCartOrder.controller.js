import AddToCartOrderModel from '../../models/homelegance/addToCartOrder.model.js';
import { mergeCartIntoOrderJson } from '../../utils/homelegance/mergeCartIntoOrderJson.js';
import { closeBrowserSession, runStep1Login } from '../../services/homelegance/step_1_login.service.js';
import { runStep2SearchProduct } from '../../services/homelegance/step_2_search_product.service.js';
import { runStep3AddToCart } from '../../services/homelegance/step_3_add_to_cart.service.js';
import { runStep4Checkout } from '../../services/homelegance/step_4_checkout.service.js';

const runningJobs = new Set();
/** orderId → { dryRun, action } */
const jobOptions = new Map();

function validatePayload(body) {
  const errors = [];
  if (!body?.orderId || !String(body.orderId).trim()) errors.push('orderId is required');
  if (!body?.brand || !String(body.brand).trim()) errors.push('brand is required');
  if (!body?.marketplace || !String(body.marketplace).trim()) errors.push('marketplace is required');
  if (body?.listingJson == null || typeof body.listingJson !== 'object') {
    errors.push('listingJson is required (object)');
  }
  if (body?.orderJson == null || typeof body.orderJson !== 'object') {
    errors.push('orderJson is required (object)');
  }
  if (body?.action != null) {
    const a = String(body.action).trim();
    if (a !== 'add_to_cart' && a !== 'place_order') {
      errors.push('action must be add_to_cart or place_order');
    }
  }
  return errors;
}

function resolveAction(raw) {
  return String(raw || '').trim() === 'place_order' ? 'place_order' : 'add_to_cart';
}

function finalize(payload) {
  const cartItems = payload.cartItems || [];
  const orderJson = mergeCartIntoOrderJson(payload.orderJson, cartItems, {
    addedToCart: payload.addedToCart,
    status: payload.status,
    dryRun: payload.dryRun,
    action: payload.action,
  });

  return {
    success: payload.status === 'cart_ready' || payload.status === 'dry_run_ok',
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

  const foundProducts = (step2.products || []).filter((p) => p.status === 'found' && p.subUrl);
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
        'Step 2: no Homelegance subUrl found in Brands_Main_Sku_Inventory (browser closed after login)',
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

  let step4 = null;
  if (doCheckout) {
    step4 = await runStep4Checkout({
      cartItems: step3.cartItems,
      dryRun,
      orderJson: opts.orderJson,
      listingJson: opts.listingJson,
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

  if (!dryRun) {
    await closeBrowserSession();
  }

  const cartItems = step3.cartItems || [];
  const allAdded =
    !dryRun &&
    cartItems.length > 0 &&
    cartItems.every((i) => i.status === 'added' && i.qtyAdded >= i.qtyRequested);

  let status = 'failed';
  if (dryRun) {
    status = step2.success && step3.success ? 'dry_run_ok' : 'dry_run_partial';
  } else if (allAdded && (!doCheckout || step4?.success)) {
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

async function processJob(orderId) {
  if (runningJobs.has(orderId)) return;
  runningJobs.add(orderId);

  const opts = jobOptions.has(orderId)
    ? jobOptions.get(orderId)
    : { dryRun: true, action: 'add_to_cart' };
  jobOptions.delete(orderId);

  const dryRun = Boolean(opts.dryRun);
  const action = resolveAction(opts.action);

  try {
    const row = await AddToCartOrderModel.findByOrderId(orderId);
    if (!row) return;

    await AddToCartOrderModel.markAdding(orderId);

    const result = await runSteps({
      orderJson: row.orderJson,
      listingJson: row.listingJson,
      brand: row.brand,
      dryRun,
      action,
    });

    await AddToCartOrderModel.markResult(orderId, {
      cartItems: result.cartItems,
      orderJson: result.orderJson,
      addedToCart: result.addedToCart,
      status: result.status,
      errorMessage: result.errorMessage,
    });
  } catch (error) {
    console.error(`[Homelegance] job failed orderId=${orderId}:`, error);
    try {
      await AddToCartOrderModel.markResult(orderId, {
        cartItems: [],
        addedToCart: false,
        status: 'failed',
        errorMessage: error.message || String(error),
      });
    } catch (e) {
      console.error(`[Homelegance] failed to persist error for ${orderId}:`, e);
    }
  } finally {
    runningJobs.delete(orderId);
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

    if (existing?.addedToCart === true && existing.status === 'cart_ready' && !body.force) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Already added to cart. Pass force=true to re-run.',
        data: existing,
      });
    }

    if (runningJobs.has(orderId) || existing?.status === 'adding') {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Add-to-cart already in progress',
        data: existing,
      });
    }

    const dryRun = body.dryRun === false || body.dryRun === 'false' ? false : true;
    const action = resolveAction(body.action);

    const row = await AddToCartOrderModel.upsertPending({
      orderId,
      brand: String(body.brand).trim(),
      marketplace: String(body.marketplace).trim(),
      listingJson: body.listingJson,
      orderJson: body.orderJson,
    });

    jobOptions.set(orderId, { dryRun, action });

    setImmediate(() => {
      processJob(orderId).catch((e) =>
        console.error(`[Homelegance] unhandled job error ${orderId}:`, e)
      );
    });

    const actionLabel =
      action === 'place_order' ? 'Place order (steps 1–4)' : 'Add to cart only (steps 1–3)';

    return res.status(202).json({
      success: true,
      queued: true,
      dryRun,
      action,
      message: dryRun
        ? `Dry-run queued — ${actionLabel}`
        : `Live job started — ${actionLabel}`,
      data: row,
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
      data: {
        orderId: data.orderId,
        brand: data.brand,
        marketplace: data.marketplace,
        addedToCart: data.addedToCart,
        status: data.status,
        cartItems: data.cartItems,
        errorMessage: data.errorMessage,
        listingJson: data.listingJson,
        orderJson: data.orderJson,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
      },
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to get cart status',
      code: error.code || 'GET_CART_ERROR',
    });
  }
}

export async function listCartOrders(req, res) {
  try {
    const query = req.query || {};
    let addedToCart;
    if (query.addedToCart === 'true' || query.addedToCart === true) addedToCart = true;
    if (query.addedToCart === 'false' || query.addedToCart === false) addedToCart = false;

    const { rows, total } = await AddToCartOrderModel.list({
      marketplace: query.marketplace,
      brand: query.brand,
      addedToCart,
      status: query.status,
      take: query.take || query.limit,
      skip: query.skip || query.offset,
    });

    return res.json({
      success: true,
      total,
      data: rows.map((r) => ({
        orderId: r.orderId,
        brand: r.brand,
        marketplace: r.marketplace,
        addedToCart: r.addedToCart,
        status: r.status,
        cartItems: r.cartItems,
        errorMessage: r.errorMessage,
        listingJson: r.listingJson,
        orderJson: r.orderJson,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to list cart orders',
      code: error.code || 'LIST_CART_ERROR',
    });
  }
}
