import { Router } from 'express';
import { authenticateJwtOrInternalApiKey } from '../../middlewares/homelegance/auth.js';
import {
  addToCart,
  downloadOrderPdf,
  fetchOrderPdf,
  getCartBulk,
  getCartStatus,
  listCartOrders,
} from '../../controllers/homelegance/addToCartOrder.controller.js';

const router = Router();

router.use(authenticateJwtOrInternalApiKey);

/** POST /api/homelegance/add-to-cart */
router.post('/', addToCart);

/** GET /api/homelegance/add-to-cart */
router.get('/', listCartOrders);

/** POST /api/homelegance/add-to-cart/bulk — rows by orderIds */
router.post('/bulk', getCartBulk);

/** POST /api/homelegance/add-to-cart/:orderId/fetch-pdf — login + Open Orders PDF by PO# */
router.post('/:orderId/fetch-pdf', fetchOrderPdf);

/** GET /api/homelegance/add-to-cart/:orderId/pdf — download saved Homelegance PDF */
router.get('/:orderId/pdf', downloadOrderPdf);

/** GET /api/homelegance/add-to-cart/:orderId */
router.get('/:orderId', getCartStatus);

export default router;
