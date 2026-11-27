/**
 * Giga DB client — AddToCartOrder (and other OPT automation state).
 * Inventory / MainSku lives on Node DB → nodeDatabase.js
 */
import './loadEnv.js';
import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis;

const prisma =
  globalForPrisma.prisma ||
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

export async function healthCheck() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { status: 'healthy', db: 'giga' };
  } catch (error) {
    return { status: 'unhealthy', db: 'giga', error: error.message };
  }
}

export async function disconnect() {
  await prisma.$disconnect();
}

export default prisma;
