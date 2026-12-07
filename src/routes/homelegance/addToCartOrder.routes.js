import { Router } from 'express';
import {
  authenticateJwtOrInternalApiKey,
  requireSuperAdmin,
} from '../../middlewares/homelegance/auth.js';
import {
  addToCart,
  deleteCartOrdersByDateRange,
  fetchOrderPdf,
  getCartStatus,
  listCartOrders,
  runAutomate,
} from '../../controllers/homelegance/addToCartOrder.controller.js';

const router = Router();

router.use(authenticateJwtOrInternalApiKey);

/** GET /api/homelegance/add-to-cart — list with pagination + filters */
router.get('/', listCartOrders);

/** DELETE /api/homelegance/add-to-cart?startDate=&endDate= — SUPER_ADMIN only */
router.delete('/', requireSuperAdmin, deleteCartOrdersByDateRange);

/**
 * POST /api/homelegance/add-to-cart/automate
 * Single or batch (max 100, bg serial):
 *   { orderId } | { orderIds: string[] }
 *   { actions: ['add_to_cart'|'place_order'|'fetch_pdf'], force?, dryRun? }
 */
router.post('/automate', runAutomate);

/** GET /api/homelegance/add-to-cart/:orderId — one row by orderId */
router.get('/:orderId', getCartStatus);

/** POST /api/homelegance/add-to-cart — action=add_to_cart | place_order (unchanged) */
router.post('/', addToCart);

/** POST /api/homelegance/add-to-cart/:orderId/fetch-pdf — sales order PDF → S3 (unchanged) */
router.post('/:orderId/fetch-pdf', fetchOrderPdf);

export default router;
