import StatusModel from '../../models/status.model.js';
import { startAutomationRun } from '../../services/automate/runAutomation.service.js';
import {
  backfillStatusFromCart,
  backfillStatusFromCartBulk,
  ensureStatusRun,
  markFailed,
  setStep,
  stepField,
} from '../../services/automate/statusSteps.service.js';

function bearerFromReq(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (authHeader && String(authHeader).toLowerCase().startsWith('bearer ')) {
    return String(authHeader).slice(7).trim();
  }
  return null;
}

/** POST /api/automate/run — one-click full pipeline */
export async function runAutomation(req, res) {
  try {
    const body = req.body || {};
    const run = await startAutomationRun({
      orderId: body.orderId,
      brand: body.brand,
      marketplace: body.marketplace,
      listingJson: body.listingJson,
      orderJson: body.orderJson,
      accountId: body.accountId,
      userId: req.user?.userId ?? body.userId ?? null,
      userEmail: req.user?.email ?? body.userEmail ?? null,
      accessToken: bearerFromReq(req),
    });

    return res.status(202).json({
      success: true,
      queued: true,
      message: 'Automate started — poll GET /api/automate/status/:orderId',
      data: run,
    });
  } catch (error) {
    console.error('[Automate] run error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to start automate',
      code: error.code || 'AUTOMATE_RUN_ERROR',
    });
  }
}

/** GET /api/automate/status/:orderId — latest run for order */
export async function getStatusByOrderId(req, res) {
  try {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'orderId required', code: 'VALIDATION_ERROR' });
    }
    // Prefer live Status; backfill from AddToCartOrder when cart/PDF ran without Status writes
    let latest =
      (await backfillStatusFromCart(orderId).catch(() => null)) ||
      (await StatusModel.findLatestByOrderId(orderId));
    if (!latest) {
      return res.status(404).json({
        success: false,
        error: 'No Status run found for this order',
        code: 'NOT_FOUND',
      });
    }
    const history = await StatusModel.listByOrderId(orderId, { take: 10 });
    return res.json({ success: true, data: latest, history });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to get status',
      code: error.code || 'STATUS_GET_ERROR',
    });
  }
}

/** GET /api/automate/status/run/:id — one run by id */
export async function getStatusByRunId(req, res) {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ success: false, error: 'id required', code: 'VALIDATION_ERROR' });
    }
    const row = await StatusModel.findById(id);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Status run not found', code: 'NOT_FOUND' });
    }
    return res.json({ success: true, data: row });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to get status run',
      code: error.code || 'STATUS_GET_ERROR',
    });
  }
}

/** GET /api/automate/status — list runs */
export async function listStatus(req, res) {
  try {
    const successRaw = req.query.success;
    let success;
    if (successRaw === 'true') success = true;
    else if (successRaw === 'false') success = false;

    const { rows, total } = await StatusModel.list({
      brand: req.query.brand,
      marketplace: req.query.marketplace,
      success,
      take: req.query.take,
      skip: req.query.skip,
    });
    return res.json({ success: true, total, data: rows });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to list status',
      code: error.code || 'STATUS_LIST_ERROR',
    });
  }
}

/** POST /api/automate/status/bulk — latest Status row per orderId */
export async function getStatusBulk(req, res) {
  try {
    const orderIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const byOrderId = await backfillStatusFromCartBulk(orderIds);
    return res.json({ success: true, data: byOrderId });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to bulk get status',
      code: error.code || 'STATUS_BULK_ERROR',
    });
  }
}

const ALLOWED_STEPS = new Set([
  'addToCart',
  'placeOrder',
  'downloadPurchaseOrderDoc',
  'downloadDocs',
  'addToQueue',
]);

/**
 * POST /api/automate/status/:orderId/steps
 * Manual one-by-one actions → write Status table steps.
 * Body: { steps: [{ step, status, errorMessage? }], brand?, marketplace? }
 *   or  { step, status, errorMessage?, brand?, marketplace? }
 */
export async function markStatusSteps(req, res) {
  try {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: 'orderId required',
        code: 'VALIDATION_ERROR',
      });
    }

    const body = req.body || {};
    const rawSteps = Array.isArray(body.steps)
      ? body.steps
      : body.step
        ? [{ step: body.step, status: body.status, errorMessage: body.errorMessage }]
        : [];

    if (!rawSteps.length) {
      return res.status(400).json({
        success: false,
        error: 'step or steps[] required',
        code: 'VALIDATION_ERROR',
      });
    }

    const run = await ensureStatusRun({
      orderId,
      brand: body.brand || 'Homelegance',
      marketplace: body.marketplace || 'GIGA',
      userId: req.user?.userId ?? body.userId ?? null,
      userEmail: req.user?.email ?? body.userEmail ?? null,
    });

    let latest = run;
    for (const item of rawSteps) {
      const step = String(item?.step || '').trim();
      const status = String(item?.status || 'success').trim().toLowerCase();
      if (!ALLOWED_STEPS.has(step) || !stepField(step)) {
        return res.status(400).json({
          success: false,
          error: `Invalid step: ${step}`,
          code: 'VALIDATION_ERROR',
        });
      }
      if (status === 'failed') {
        latest = await markFailed(run.id, step, item?.errorMessage || `${step} failed`);
      } else if (status === 'running' || status === 'pending' || status === 'skipped') {
        latest = await setStep(run.id, step, status);
      } else {
        latest = await setStep(run.id, step, 'success', {
          errorStep: null,
          errorMessage: null,
          success: null,
        });
      }
    }

    return res.json({ success: true, data: latest });
  } catch (error) {
    console.error('[Automate] markStatusSteps error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to mark status steps',
      code: error.code || 'STATUS_MARK_ERROR',
    });
  }
}
