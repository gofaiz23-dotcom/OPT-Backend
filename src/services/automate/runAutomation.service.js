import StatusModel from '../../models/status.model.js';
import AddToCartOrderModel from '../../models/homelegance/addToCartOrder.model.js';
import { mergeCartIntoOrderJson } from '../../utils/homelegance/mergeCartIntoOrderJson.js';
import { closeBrowserSession, runStep1Login } from '../homelegance/step_1_login.service.js';
import { runStep2SearchProduct } from '../homelegance/step_2_search_product.service.js';
import { runStep3AddToCart } from '../homelegance/step_3_add_to_cart.service.js';
import {
  resolvePurchaseOrder,
  runFetchSalesOrderPdf,
  runStep4Checkout,
} from '../homelegance/step_4_checkout.service.js';
import {
  addOrderToGigaQueue,
  extractUploadFromOrderJson,
  uploadHasUrls,
} from './gigaQueue.client.js';

const runningRuns = new Set();

function stepField(step) {
  const map = {
    addToCart: 'addToCartStatus',
    placeOrder: 'placeOrderStatus',
    downloadPurchaseOrderDoc: 'downloadPurchaseOrderDocStatus',
    downloadDocs: 'downloadDocsStatus',
    addToQueue: 'addToQueueStatus',
  };
  return map[step];
}

async function setStep(runId, step, status, extra = {}) {
  const field = stepField(step);
  const data = { ...extra };
  if (field) data[field] = status;
  return StatusModel.updateRun(runId, data);
}

async function markFailed(runId, step, message) {
  const field = stepField(step);
  const data = {
    success: false,
    errorStep: step,
    errorMessage: message || 'Failed',
  };
  if (field) data[field] = 'failed';
  return StatusModel.updateRun(runId, data);
}

async function runHomelegancePlaceOrder({ orderId, brand, marketplace, listingJson, orderJson }) {
  const steps = [];
  const step1 = await runStep1Login({ dryRun: false });
  steps.push(step1);
  if (!step1.success) {
    return {
      ok: false,
      step: 'addToCart',
      error: step1.error || 'Login failed',
      cartItems: [],
      orderJson,
      addedToCart: false,
    };
  }

  const step2 = await runStep2SearchProduct({
    orderJson,
    listingJson,
    brand,
    dryRun: false,
  });
  steps.push(step2);
  const foundProducts = (step2.products || []).filter((p) => p.status === 'found' && p.subSku);
  if (!foundProducts.length) {
    await closeBrowserSession().catch(() => undefined);
    return {
      ok: false,
      step: 'addToCart',
      error: step2.error || 'No products found for cart',
      cartItems: step2.products || [],
      orderJson,
      addedToCart: false,
    };
  }

  const step3 = await runStep3AddToCart({ products: foundProducts, dryRun: false });
  steps.push(step3);
  const cartItems = step3.cartItems || [];
  const allAdded =
    cartItems.length > 0 &&
    cartItems.every((i) => i.status === 'added' && i.qtyAdded >= i.qtyRequested);

  if (!allAdded) {
    await closeBrowserSession().catch(() => undefined);
    return {
      ok: false,
      step: 'addToCart',
      error: step3.error || 'Add to cart incomplete',
      cartItems,
      orderJson: mergeCartIntoOrderJson(orderJson, cartItems, {
        addedToCart: false,
        status: 'partial',
        action: 'place_order',
      }),
      addedToCart: false,
    };
  }

  const step4 = await runStep4Checkout({
    cartItems,
    dryRun: false,
    stopBeforeConfirm: false,
    orderJson,
    listingJson,
    marketplace: marketplace || 'Giga',
  });
  steps.push(step4);
  await closeBrowserSession().catch(() => undefined);

  if (!step4.success) {
    return {
      ok: false,
      step: 'placeOrder',
      error: step4.error || 'Checkout / place order failed',
      cartItems,
      orderJson: mergeCartIntoOrderJson(orderJson, cartItems, {
        addedToCart: true,
        status: 'cart_ready',
        action: 'place_order',
        checkout: step4.checkout || null,
      }),
      addedToCart: true,
      checkout: step4.checkout || null,
    };
  }

  return {
    ok: true,
    cartItems,
    orderJson: mergeCartIntoOrderJson(orderJson, cartItems, {
      addedToCart: true,
      status: 'order_placed',
      action: 'place_order',
      checkout: step4.checkout || null,
    }),
    addedToCart: true,
    checkout: step4.checkout || null,
  };
}

/**
 * Background pipeline: place order → PO PDF → Giga docs+queue.
 */
export async function processAutomationRun(runId, payload = {}) {
  if (runningRuns.has(runId)) return;
  runningRuns.add(runId);

  try {
    const run = await StatusModel.findById(runId);
    if (!run) return;

    const orderId = run.orderId;
    const brand = run.brand;
    const marketplace = run.marketplace;
    let listingJson = payload.listingJson;
    let orderJson = payload.orderJson;
    const accountId = payload.accountId || orderJson?.accountId || '';
    const accessToken = payload.accessToken || null;

    // Persist / refresh AddToCartOrder row for Homelegance tracking
    await AddToCartOrderModel.upsertPending({
      orderId,
      brand,
      marketplace,
      listingJson: listingJson && typeof listingJson === 'object' ? listingJson : {},
      orderJson: orderJson && typeof orderJson === 'object' ? orderJson : { orderNo: orderId },
    });

    // —— 1–2 Add to cart + place order ——
    await setStep(runId, 'addToCart', 'running');
    await setStep(runId, 'placeOrder', 'pending');

    if (!/^homelegance$/i.test(brand)) {
      await markFailed(runId, 'addToCart', `Brand "${brand}" place-order not implemented yet`);
      return;
    }

    const placed = await runHomelegancePlaceOrder({
      orderId,
      brand,
      marketplace,
      listingJson,
      orderJson,
    });

    await AddToCartOrderModel.markResult(orderId, {
      cartItems: placed.cartItems || [],
      addedToCart: Boolean(placed.addedToCart),
      status: placed.ok ? 'order_placed' : placed.addedToCart ? 'cart_ready' : 'failed',
      errorMessage: placed.ok ? null : placed.error,
      orderJson: placed.orderJson,
    });
    orderJson = placed.orderJson || orderJson;

    if (!placed.ok && placed.step === 'addToCart') {
      await setStep(runId, 'addToCart', 'failed');
      await markFailed(runId, 'addToCart', placed.error);
      return;
    }

    await setStep(runId, 'addToCart', 'success');

    if (!placed.ok) {
      await setStep(runId, 'placeOrder', 'failed');
      await markFailed(runId, 'placeOrder', placed.error);
      return;
    }
    await setStep(runId, 'placeOrder', 'success');

    // —— 3 Download purchase order PDF ——
    await setStep(runId, 'downloadPurchaseOrderDoc', 'running');
    const purchaseOrder = resolvePurchaseOrder(orderJson, marketplace);
    const pdfResult = await runFetchSalesOrderPdf({
      orderId,
      brand,
      orderJson,
      marketplace,
      purchaseOrder,
    });

    if (!pdfResult.success || !pdfResult.pdfDocs?.length) {
      await setStep(runId, 'downloadPurchaseOrderDoc', 'failed');
      await markFailed(
        runId,
        'downloadPurchaseOrderDoc',
        pdfResult.error || 'Purchase order PDF not found'
      );
      return;
    }

    const prevHl = (orderJson && orderJson.homeleganceOrder) || {};
    const pdfDocs = (pdfResult.pdfDocs || []).map((d) => {
      const { _buffer, filePath, ...rest } = d || {};
      return { ...rest, filePath: null };
    });
    orderJson = {
      ...(orderJson && typeof orderJson === 'object' ? orderJson : {}),
      homeleganceOrder: {
        ...prevHl,
        purchaseOrder: pdfResult.purchaseOrder || purchaseOrder,
        salesOrder: pdfResult.salesOrder || prevHl.salesOrder || null,
        pdfDocs,
        docUrls: pdfDocs.map((d) => d.url || d.relativePath || d.fileName).filter(Boolean),
        updatedAt: new Date().toISOString(),
      },
    };
    const cartRow = await AddToCartOrderModel.findByOrderId(orderId);
    if (cartRow) {
      await AddToCartOrderModel.markResult(orderId, {
        cartItems: cartRow.cartItems || [],
        addedToCart: cartRow.addedToCart,
        status: cartRow.status || 'order_placed',
        errorMessage: cartRow.errorMessage || null,
        orderJson,
      });
    }
    await setStep(runId, 'downloadPurchaseOrderDoc', 'success');

    // —— 4–5 Download docs + add to queue (existing Giga API) ——
    await setStep(runId, 'downloadDocs', 'running');
    await setStep(runId, 'addToQueue', 'running');

    const upload = extractUploadFromOrderJson(orderJson);
    if (!uploadHasUrls(upload)) {
      await setStep(runId, 'downloadDocs', 'failed');
      await setStep(runId, 'addToQueue', 'failed');
      await markFailed(
        runId,
        'downloadDocs',
        'No shipping/BOL docs in orderJson.printExpressInfo — cannot queue'
      );
      return;
    }

    if (!accountId) {
      await setStep(runId, 'addToQueue', 'failed');
      await markFailed(runId, 'addToQueue', 'accountId required for Giga add-to-queue');
      return;
    }

    const queueResult = await addOrderToGigaQueue({
      marketplace,
      orderId,
      accountId,
      orderJson,
      upload,
      listings: listingJson || undefined,
      accessToken,
    });

    if (!queueResult.success) {
      await setStep(runId, 'downloadDocs', 'failed');
      await setStep(runId, 'addToQueue', 'failed');
      await markFailed(runId, 'addToQueue', queueResult.error || 'Giga add-to-queue failed');
      return;
    }

    // Giga queue job downloads docs in background — mark both success when accepted
    await setStep(runId, 'downloadDocs', 'success');
    await setStep(runId, 'addToQueue', 'success');
    await StatusModel.updateRun(runId, {
      success: true,
      errorStep: null,
      errorMessage: null,
    });
  } catch (error) {
    console.error(`[Automation] run ${runId} failed:`, error);
    try {
      await StatusModel.updateRun(runId, {
        success: false,
        errorStep: 'addToCart',
        errorMessage: error.message || String(error),
        addToCartStatus: 'failed',
      });
    } catch {
      /* ignore */
    }
  } finally {
    runningRuns.delete(runId);
  }
}

export async function startAutomationRun(opts = {}) {
  const orderId = String(opts.orderId || '').trim();
  const brand = String(opts.brand || '').trim();
  const marketplace = String(opts.marketplace || '').trim();
  if (!orderId || !brand || !marketplace) {
    const err = new Error('orderId, brand, and marketplace are required');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (opts.listingJson == null || typeof opts.listingJson !== 'object') {
    const err = new Error('listingJson is required (object)');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (opts.orderJson == null || typeof opts.orderJson !== 'object') {
    const err = new Error('orderJson is required (object)');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const run = await StatusModel.createRun({
    orderId,
    brand,
    marketplace,
    userId: opts.userId ?? null,
    userEmail: opts.userEmail ?? null,
  });

  setImmediate(() => {
    processAutomationRun(run.id, {
      listingJson: opts.listingJson,
      orderJson: opts.orderJson,
      accountId: opts.accountId,
      accessToken: opts.accessToken,
    }).catch((e) => console.error(`[Automation] unhandled run ${run.id}:`, e));
  });

  return run;
}
