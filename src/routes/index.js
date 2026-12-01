import { Router } from 'express';
import homeleganceRoutes from './homelegance/index.js';
import automateRoutes from './automate/index.js';

const router = Router();

router.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'opt_backend' });
});

router.use('/homelegance', homeleganceRoutes);
router.use('/automate', automateRoutes);

export default router;
