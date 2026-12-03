import './src/config/loadEnv.js';
import app from './app.js';
import prisma, { disconnect, healthCheck } from './src/config/database.js';
import { disconnectNodeDb, healthCheckNodeDb } from './src/config/nodeDatabase.js';
import { getS3StartupInfo } from './src/utils/homelegance/s3Storage.js';

const PORT = process.env.PORT || 8002;

function envName() {
  const raw = String(process.env.NODE_ENV || 'development').trim().toLowerCase();
  if (raw === 'production' || raw === 'prod') return 'production';
  if (raw === 'staging' || raw === 'stage') return 'staging';
  return raw || 'development';
}

function safeDbHost(databaseUrl) {
  try {
    const u = new URL(String(databaseUrl || '').replace(/^postgresql:/i, 'http:'));
    return u.host || 'unknown';
  } catch {
    return 'unknown';
  }
}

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
           ) AS has_add_to_cart_order
  `;
  const info = Array.isArray(dbInfo) ? dbInfo[0] : dbInfo;
  if (!info?.has_add_to_cart_order) {
    throw new Error(
      'AddToCartOrder table missing on Giga DB. Run: node scripts/create_add_to_cart_order_giga.js'
    );
  }

  const nodeHealth = await healthCheckNodeDb();
  const s3 = getS3StartupInfo();
  const env = envName();
  const gigaDb = info?.db || 'unknown';
  const gigaHost = safeDbHost(process.env.DATABASE_URL);
  const nodeDb = nodeHealth.db || 'unknown';
  const nodeHost = safeDbHost(nodeHealth.url);
  const nodeLine =
    nodeHealth.status === 'connected'
      ? `connected  db=${nodeDb}  host=${nodeHost}${nodeHealth.configured ? '' : '  (fallback DATABASE_URL)'}`
      : `failed  host=${nodeHost}  ${nodeHealth.error || ''}`.trim();

  app.listen(PORT, () => {
    console.log('');
    console.log('=== opt_backend ===');
    console.log(`env        : ${env}`);
    console.log(`giga db    : connected  db=${gigaDb}  host=${gigaHost}`);
    console.log(`node db    : ${nodeLine}`);
    console.log(`port       : ${PORT}`);
    console.log(
      s3.connected
        ? `s3         : connected  bucket=${s3.bucket}  endpoint=${s3.endpoint}`
        : 's3         : not configured'
    );
    console.log('===================');
    console.log('');
  });
}

startServer().catch((error) => {
  console.error('Failed to start opt_backend:', error);
  process.exit(1);
});
