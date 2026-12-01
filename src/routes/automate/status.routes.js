import { Router } from 'express';
import { authenticateJwtOrInternalApiKey } from '../../middlewares/auth.js';
import {
  getStatusByOrderId,
  getStatusByRunId,
  getStatusBulk,
  listStatus,
  runAutomation,
} from '../../controllers/automate/status.controller.js';

const router = Router();

router.use(authenticateJwtOrInternalApiKey);

/** POST /api/automate/run */
router.post('/run', runAutomation);

/** GET /api/automate/status */
router.get('/status', listStatus);

/** POST /api/automate/status/bulk — latest Status per orderId */
router.post('/status/bulk', getStatusBulk);

/** GET /api/automate/status/run/:id */
router.get('/status/run/:id', getStatusByRunId);

/** GET /api/automate/status/:orderId */
router.get('/status/:orderId', getStatusByOrderId);

export default router;
