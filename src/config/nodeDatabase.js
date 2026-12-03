/**
 * Node DB client — Brands_Main_Sku_Inventory / listings (fhs_tech_Backend).
 * AddToCartOrder lives on Giga DB (see database.js).
 */
import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis;

const nodeDbUrl = (process.env.NODE_DATABASE_URL || '').trim();

const nodePrisma =
  globalForPrisma.nodePrisma ||
  new PrismaClient({
    datasources: {
      db: {
        url: nodeDbUrl || process.env.DATABASE_URL,
      },
    },
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.nodePrisma = nodePrisma;
}

if (!nodeDbUrl) {
  console.warn(
    '[opt_backend] NODE_DATABASE_URL not set — inventory queries may hit Giga DB by mistake'
  );
}

export async function healthCheckNodeDb() {
  const url = nodeDbUrl || process.env.DATABASE_URL || '';
  try {
    const rows = await nodePrisma.$queryRaw`SELECT current_database() AS db`;
    const db = Array.isArray(rows) ? rows[0]?.db : rows?.db;
    return {
      status: 'connected',
      db: db || 'unknown',
      configured: Boolean(nodeDbUrl),
      url,
    };
  } catch (error) {
    return {
      status: 'failed',
      db: null,
      configured: Boolean(nodeDbUrl),
      url,
      error: error.message,
    };
  }
}

export async function disconnectNodeDb() {
  await nodePrisma.$disconnect();
}

export default nodePrisma;
