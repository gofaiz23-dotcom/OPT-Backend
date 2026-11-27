import { Router } from 'express';
import { authenticateJwtOrInternalApiKey } from '../../middlewares/homelegance/auth.js';
import {
  addToCart,
  getCartStatus,
  listCartOrders,
} from '../../controllers/homelegance/addToCartOrder.controller.js';

const router = Router();

router.use(authenticateJwtOrInternalApiKey);

/** POST /api/homelegance/add-to-cart */
router.post('/', addToCart);

/** GET /api/homelegance/add-to-cart */
router.get('/', listCartOrders);

/** GET /api/homelegance/add-to-cart/:orderId */
router.get('/:orderId', getCartStatus);

export default router;
