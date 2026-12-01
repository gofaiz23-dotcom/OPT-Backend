import './src/config/loadEnv.js';
import app from './app.js';
import prisma, { disconnect, healthCheck } from './src/config/database.js';
import { disconnectNodeDb } from './src/config/nodeDatabase.js';

const PORT = process.env.PORT || 8002;

async function gracefulShutdown(signal) {
  console.log(`Received ${signal}, shutting down opt_backend...`);
  try {
    await disconnect();
    await disconnectNodeDb();
    process.exit(0);
  } catch (error) {
    console.error('Shutdown error:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

async function startServer() {
  const health = await healthCheck();
  if (health.status !== 'healthy') {
    throw new Error(`Database health check failed: ${health.error || 'unknown'}`);
  }

  await prisma.$connect();

  const dbInfo = await prisma.$queryRaw`
    SELECT current_database() AS db,
           EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'AddToCartOrder'
           ) AS has_add_to_cart_order,
           EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'Status'
           ) AS has_status
  `;
  const info = Array.isArray(dbInfo) ? dbInfo[0] : dbInfo;
  console.log(
    `[opt_backend] Giga DB=${info?.db} AddToCartOrder=${info?.has_add_to_cart_order ? 'yes' : 'MISSING'} Status=${info?.has_status ? 'yes' : 'MISSING'}`
  );
  if (!info?.has_add_to_cart_order) {
    throw new Error(
      'AddToCartOrder table missing on Giga DB. Run: node scripts/create_add_to_cart_order_giga.js'
    );
  }
  if (!info?.has_status) {
    console.warn(
      '[opt_backend] Status table missing — run: node scripts/create_status_table_giga.js'
    );
  }

  app.listen(PORT, () => {
    console.log(`opt_backend listening on port ${PORT}`);
  });
}

startServer().catch((error) => {
  console.error('Failed to start opt_backend:', error);
  process.exit(1);
});
