import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const url = (process.env.DATABASE_URL || '').trim();
console.log('DATABASE_URL host/db:', url.replace(/:[^:@/]+@/, ':***@'));

const prisma = new PrismaClient();
try {
  const rows = await prisma.$queryRaw`
    SELECT current_database() AS db,
           EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'AddToCartOrder'
           ) AS has_table
  `;
  console.log(rows);
} catch (e) {
  console.error(e);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
