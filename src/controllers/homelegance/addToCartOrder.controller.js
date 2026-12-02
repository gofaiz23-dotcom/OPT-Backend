import path from 'path';
import AddToCartOrderModel from '../../models/homelegance/addToCartOrder.model.js';
import { mergeCartIntoOrderJson } from '../../utils/homelegance/mergeCartIntoOrderJson.js';
import { closeBrowserSession, runStep1Login } from '../../services/homelegance/step_1_login.service.js';
import { runStep2SearchProduct } from '../../services/homelegance/step_2_search_product.service.js';
import { runStep3AddToCart } from '../../services/homelegance/step_3_add_to_cart.service.js';
import {
  resolvePurchaseOrder,
  resolveHomelegancePdfFile,
  runFetchSalesOrderPdf,
  runStep4Checkout,
} from '../../services/homelegance/step_4_checkout.service.js';
import {
  ensureStatusRun,
  markFailed,
  setStep,
} from '../../services/automate/statusSteps.service.js';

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

  // Batch Input needs model# + qty (subUrl optional)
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

  // Rehearsal: leave browser open so you can inspect the Confirm Order page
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
    // Cart ok but checkout failed — keep cart_ready so UI still shows In cart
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

async function syncStatusForCartJob({ orderId, row, action, result, statusRun }) {
  if (!statusRun?.id) return;
  const runId = statusRun.id;
  try {
    const okCart =
      result.status === 'cart_ready' ||
      result.status === 'order_placed' ||
      result.status === 'rehearsal_ok' ||
      result.status === 'dry_run_ok' ||
      result.addedToCart;

    if (okCart) {
      await setStep(runId, 'addToCart', 'success');
    } else if (result.status === 'partial') {
      await setStep(runId, 'addToCart', 'failed', {
        errorStep: 'addToCart',
        errorMessage: result.errorMessage || 'Partial cart',
        success: false,
      });
    } else {
      await markFailed(runId, 'addToCart', result.errorMessage || 'Add to cart failed');
      return;
    }

    if (action !== 'place_order') return;

    if (result.status === 'order_placed' || result.status === 'rehearsal_ok') {
      await setStep(runId, 'placeOrder', 'success', {
        errorStep: null,
        errorMessage: null,
        success: null,
      });
      const pdfDocs =
        result.checkout?.pdfDocs ||
        result.orderJson?.homeleganceOrder?.pdfDocs ||
        [];
      if (Array.isArray(pdfDocs) && pdfDocs.length > 0) {
        await setStep(runId, 'downloadPurchaseOrderDoc', 'success');
      }
    } else {
      await markFailed(
        runId,
        'placeOrder',
        result.errorMessage || 'Place order / payment failed'
      );
    }
  } catch (e) {
    console.warn(
      `[Homelegance] Status sync failed orderId=${orderId}:`,
      e?.message || e
    );
  }
}

async function processJob(orderId) {
  if (runningJobs.has(orderId)) return;
  runningJobs.add(orderId);

  const opts = jobOptions.has(orderId)
    ? jobOptions.get(orderId)
    : { dryRun: true, action: 'add_to_cart', stopBeforeConfirm: false };
  jobOptions.delete(orderId);

  const dryRun = Boolean(opts.dryRun);
  const action = resolveAction(opts.action);
  const stopBeforeConfirm = Boolean(opts.stopBeforeConfirm);
  let statusRun = null;

  try {
    const row = await AddToCartOrderModel.findByOrderId(orderId);
    if (!row) return;

    await AddToCartOrderModel.markAdding(orderId);

    try {
      statusRun = await ensureStatusRun({
        orderId,
        brand: row.brand,
        marketplace: row.marketplace,
      });
      await setStep(statusRun.id, 'addToCart', 'running');
      if (action === 'place_order') {
        await setStep(statusRun.id, 'placeOrder', 'pending');
      }
    } catch (statusErr) {
      console.warn(
        `[Homelegance] could not open Status run for ${orderId}:`,
        statusErr?.message || statusErr
      );
    }

    const result = await runSteps({
      orderJson: row.orderJson,
      listingJson: row.listingJson,
      brand: row.brand,
      dryRun,
      action,
      stopBeforeConfirm,
    });

    await AddToCartOrderModel.markResult(orderId, {
      cartItems: result.cartItems,
      orderJson: result.orderJson,
      addedToCart: result.addedToCart,
      status: result.status,
      errorMessage: result.errorMessage,
    });

    await syncStatusForCartJob({ orderId, row, action, result, statusRun });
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
    if (statusRun?.id) {
      try {
        await markFailed(
          statusRun.id,
          action === 'place_order' ? 'placeOrder' : 'addToCart',
          error.message || String(error)
        );
      } catch {
        /* ignore */
      }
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

    const actionPeek = resolveAction(body.action);

    if (existing?.status === 'order_placed' && !body.force) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Homelegance order already placed. Pass force=true to re-run.',
        data: existing,
      });
    }

    if (
      existing?.addedToCart === true &&
      existing.status === 'cart_ready' &&
      actionPeek === 'add_to_cart' &&
      !body.force
    ) {
      return res.status(200).json({
        success: true,
        queued: false,
        message: 'Already added to cart. Pass force=true to re-run, or action=place_order to checkout.',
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

    // rehearsal / stopBeforeConfirm ⇒ live browser, stop before Confirm Order
    const stopBeforeConfirm =
      body.stopBeforeConfirm === true ||
      body.stopBeforeConfirm === 'true' ||
      body.rehearsal === true ||
      body.rehearsal === 'true';
    let dryRun = body.dryRun === false || body.dryRun === 'false' ? false : true;
    if (stopBeforeConfirm) dryRun = false; // must open browser to rehearse
    const action = stopBeforeConfirm ? 'place_order' : actionPeek;

    const row = await AddToCartOrderModel.upsertPending({
      orderId,
      brand: String(body.brand).trim(),
      marketplace: String(body.marketplace).trim(),
      listingJson: body.listingJson,
      orderJson: body.orderJson,
    });

    jobOptions.set(orderId, { dryRun, action, stopBeforeConfirm });

    setImmediate(() => {
      processJob(orderId).catch((e) =>
        console.error(`[Homelegance] unhandled job error ${orderId}:`, e)
      );
    });

    const actionLabel = stopBeforeConfirm
      ? 'Rehearsal (browser open — stop before Confirm Order)'
      : action === 'place_order'
        ? 'Place order (steps 1–4)'
        : 'Add to cart only (steps 1–3)';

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

function serializeCartRow(data) {
  return {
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
  };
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

/** POST /api/homelegance/add-to-cart/bulk — cart rows by orderIds (queue Docs/JSON). */
export async function getCartBulk(req, res) {
  try {
    const orderIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const rows = await AddToCartOrderModel.findByOrderIds(orderIds);
    const byOrderId = {};
    for (const row of rows) {
      const oj = row.orderJson && typeof row.orderJson === 'object' ? row.orderJson : {};
      // Strip heavy listing dump — keep only homeleganceOrder for Docs/JSON
      byOrderId[row.orderId] = {
        orderId: row.orderId,
        brand: row.brand,
        marketplace: row.marketplace,
        addedToCart: row.addedToCart,
        status: row.status,
        errorMessage: row.errorMessage,
        orderJson: {
          orderNo: oj.orderNo || oj.order_no || row.orderId,
          homeleganceOrder: oj.homeleganceOrder || null,
          addToCart: oj.addToCart || null,
        },
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    }
    return res.json({ success: true, data: byOrderId });
  } catch (error) {
    console.error('[Cart] bulk error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to bulk get cart orders',
      code: error.code || 'CART_BULK_ERROR',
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
      data: rows.map((r) => serializeCartRow(r)),
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to list cart orders',
      code: error.code || 'LIST_CART_ERROR',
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
    const marketplace = String(body.marketplace || 'Giga').trim();
    const brand = String(body.brand || 'Homelegance').trim();
    const orderJson =
      body.orderJson && typeof body.orderJson === 'object'
        ? body.orderJson
        : { orderNo: orderId };
    if (!orderJson.orderNo && !orderJson.order_no) orderJson.orderNo = orderId;

    // Ensure row exists — if DB tunnel is down, still fetch PDF using request body
    let row = null;
    try {
      row = await AddToCartOrderModel.findByOrderId(orderId);
      if (!row) {
        row = await AddToCartOrderModel.upsertPending({
          orderId,
          brand,
          marketplace,
          listingJson:
            body.listingJson && typeof body.listingJson === 'object' ? body.listingJson : {},
          orderJson,
        });
      }
    } catch (dbErr) {
      console.warn(
        '[Homelegance] DB unavailable for fetch-pdf — continuing with body orderJson:',
        dbErr?.message || dbErr
      );
    }

    // Use the PO we typed at place-order (e.g. NG-CS697262442), not a rebuilt month prefix
    const purchaseOrder = resolvePurchaseOrder(
      (row && row.orderJson) || orderJson,
      (row && row.marketplace) || marketplace,
      body.purchaseOrder || body.po
    );

    if (runningJobs.has(orderId)) {
      return res.status(409).json({
        success: false,
        error: 'Another Homelegance job is already running for this order',
        code: 'JOB_IN_PROGRESS',
      });
    }

    let statusRun = null;
    try {
      statusRun = await ensureStatusRun({
        orderId,
        brand: brand || (row && row.brand) || 'Homelegance',
        marketplace: marketplace || (row && row.marketplace) || 'GIGA',
      });
      await setStep(statusRun.id, 'downloadPurchaseOrderDoc', 'running');
    } catch (statusErr) {
      console.warn(
        `[Homelegance] could not open Status run for fetch-pdf ${orderId}:`,
        statusErr?.message || statusErr
      );
    }

    runningJobs.add(orderId);
    let fetchResult;
    try {
      fetchResult = await runFetchSalesOrderPdf({
        orderId,
        brand: brand || 'Homelegance',
        orderJson: (row && row.orderJson) || orderJson,
        marketplace: (row && row.marketplace) || marketplace,
        purchaseOrder,
      });
    } finally {
      runningJobs.delete(orderId);
    }

    if (!fetchResult.success || !fetchResult.pdfDocs?.length) {
      if (statusRun?.id) {
        try {
          await markFailed(
            statusRun.id,
            'downloadPurchaseOrderDoc',
            fetchResult.error || 'PDF not found for this Purchase Order #'
          );
        } catch {
          /* ignore */
        }
      }
      return res.status(404).json({
        success: false,
        error: fetchResult.error || 'PDF not found for this Purchase Order #',
        code: 'PDF_FETCH_FAILED',
        purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
        salesOrder: fetchResult.salesOrder || null,
      });
    }

    const pdfDocsRaw = fetchResult.pdfDocs || [];
    const responseBuffer = pdfDocsRaw[0]?._buffer || null;
    // Never persist local paths / buffers in DB — S3 URL only
    const pdfDocs = pdfDocsRaw.map((d) => {
      const { _buffer, filePath, ...rest } = d || {};
      return { ...rest, filePath: null };
    });
    const baseOrderJson =
      (row && row.orderJson && typeof row.orderJson === 'object' ? row.orderJson : null) ||
      orderJson;
    const prevHl = (baseOrderJson && baseOrderJson.homeleganceOrder) || {};
    const nextOrderJson = {
      ...baseOrderJson,
      homeleganceOrder: {
        ...prevHl,
        purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
        salesOrder: fetchResult.salesOrder || prevHl.salesOrder || null,
        pdfDocs,
        docUrls: pdfDocs.map((d) => d.url || d.relativePath || d.fileName).filter(Boolean),
        updatedAt: new Date().toISOString(),
      },
    };

    try {
      await AddToCartOrderModel.markResult(orderId, {
        cartItems: (row && row.cartItems) || [],
        addedToCart: (row && row.addedToCart) || false,
        status: (row && row.status) || 'pending',
        errorMessage: (row && row.errorMessage) || null,
        orderJson: nextOrderJson,
      });
    } catch (dbSaveErr) {
      console.warn(
        '[Homelegance] PDF uploaded but DB save failed:',
        dbSaveErr?.message || dbSaveErr
      );
    }

    if (statusRun?.id) {
      try {
        await setStep(statusRun.id, 'downloadPurchaseOrderDoc', 'success', {
          errorStep: null,
          errorMessage: null,
          success: null,
        });
      } catch (statusSaveErr) {
        console.warn(
          '[Homelegance] PDF ok but Status save failed:',
          statusSaveErr?.message || statusSaveErr
        );
      }
    }

    const fileName = pdfDocs[0]?.fileName || `${orderId}-homelegance.pdf`;
    const s3Url = pdfDocs[0]?.url || null;
    // JSON only — never Content-Disposition/attachment (that triggers browser Save As)
    return res.json({
      success: true,
      fileName,
      url: s3Url,
      relativePath: pdfDocs[0]?.relativePath || null,
      s3Key: pdfDocs[0]?.s3Key || null,
      purchaseOrder: fetchResult.purchaseOrder || purchaseOrder,
      salesOrder: fetchResult.salesOrder || null,
      bytes: responseBuffer?.length || null,
    });
  } catch (error) {
    console.error('[Homelegance] fetchOrderPdf error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to fetch PDF',
      code: error.code || 'PDF_FETCH_ERROR',
    });
  }
}

/**
 * GET /api/homelegance/add-to-cart/:orderId/pdf
 * Download Homelegance order PDF saved after place (matched by Purchase Order #).
 */
export async function downloadOrderPdf(req, res) {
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

    const hl = data.orderJson?.homeleganceOrder || {};
    const pdfDocs = Array.isArray(hl.pdfDocs) ? hl.pdfDocs : [];
    const requested = String(req.query.file || '').trim();

    let chosen =
      (requested && pdfDocs.find((d) => d.fileName === requested || path.basename(d.filePath || '') === requested)) ||
      pdfDocs.find((d) => d.fileName || d.filePath) ||
      null;

    if (!chosen) {
      return res.status(404).json({
        success: false,
        error: 'No Homelegance PDF saved for this order yet',
        code: 'PDF_NOT_FOUND',
        purchaseOrder: hl.purchaseOrder || hl.shipping?.po || null,
        salesOrder: hl.salesOrder || null,
      });
    }

    const fileName = chosen.fileName || `${orderId}-homelegance.pdf`;
    // Prefer streaming bytes (email attach / CORS) over redirect to Contabo
    const remoteUrl = String(chosen.url || '').trim();
    if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
      try {
        const upstream = await fetch(remoteUrl);
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 0) {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader(
              'Content-Disposition',
              `inline; filename="${path.basename(fileName)}"`
            );
            res.setHeader('X-Homelegance-S3-Url', remoteUrl);
            return res.send(buf);
          }
        }
      } catch (proxyErr) {
        console.warn(
          '[Homelegance] S3 proxy failed, falling back to disk/redirect:',
          proxyErr?.message || proxyErr
        );
      }
    }

    const full =
      resolveHomelegancePdfFile(fileName) ||
      (chosen.filePath && resolveHomelegancePdfFile(path.basename(chosen.filePath)));
    if (!full) {
      if (remoteUrl) {
        res.setHeader('X-Homelegance-S3-Url', remoteUrl);
        return res.redirect(remoteUrl);
      }
      return res.status(404).json({
        success: false,
        error: 'PDF not on S3 and not on disk',
        code: 'PDF_FILE_MISSING',
        fileName,
      });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(full)}"`);
    return res.sendFile(full);
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to download PDF',
      code: error.code || 'PDF_DOWNLOAD_ERROR',
    });
  }
}
