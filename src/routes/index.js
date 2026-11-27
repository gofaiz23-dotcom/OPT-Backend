import { Router } from 'express';
import homeleganceRoutes from './homelegance/index.js';

const router = Router();

router.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'opt_backend' });
});

router.use('/homelegance', homeleganceRoutes);

export default router;
