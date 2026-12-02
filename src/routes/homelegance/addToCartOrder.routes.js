import { Router } from 'express';
import { authenticateJwtOrInternalApiKey } from '../../middlewares/homelegance/auth.js';
import {
  addToCart,
  fetchOrderPdf,
  getCartStatus,
  listCartOrders,
} from '../../controllers/homelegance/addToCartOrder.controller.js';

const router = Router();

router.use(authenticateJwtOrInternalApiKey);

/** GET /api/homelegance/add-to-cart — list with pagination + filters */
router.get('/', listCartOrders);

/** GET /api/homelegance/add-to-cart/:orderId — one row by orderId */
router.get('/:orderId', getCartStatus);

/** POST /api/homelegance/add-to-cart — action=add_to_cart | place_order */
router.post('/', addToCart);

/** POST /api/homelegance/add-to-cart/:orderId/fetch-pdf — sales order PDF → S3 */
router.post('/:orderId/fetch-pdf', fetchOrderPdf);

export default router;
