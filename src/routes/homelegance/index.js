import { Router } from 'express';
import addToCartOrderRoutes from './addToCartOrder.routes.js';

const router = Router();

router.use('/add-to-cart', addToCartOrderRoutes);

export default router;
