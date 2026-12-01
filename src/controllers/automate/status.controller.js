import StatusModel from '../../models/status.model.js';
import { startAutomationRun } from '../../services/automate/runAutomation.service.js';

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
    const latest = await StatusModel.findLatestByOrderId(orderId);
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
    const rows = await StatusModel.findLatestByOrderIds(orderIds);
    const byOrderId = {};
    for (const row of rows) {
      byOrderId[row.orderId] = row;
    }
    return res.json({ success: true, data: byOrderId });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to bulk get status',
      code: error.code || 'STATUS_BULK_ERROR',
    });
  }
}
