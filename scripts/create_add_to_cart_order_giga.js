/**
 * Create AddToCartOrder on Giga DB only (CREATE IF NOT EXISTS — no drops).
 * Usage: node scripts/create_add_to_cart_order_giga.js
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const url = (process.env.DATABASE_URL || '').trim();
if (!url) {
  console.error('DATABASE_URL missing');
  process.exit(1);
}
if (!/gigadb|hawaslytechgigadb/i.test(url)) {
  console.error('Refusing: DATABASE_URL must point at Giga DB. Current URL does not look like Giga.');
  process.exit(1);
}

const statements = [
  `CREATE TABLE IF NOT EXISTS "AddToCartOrder" (
  "id" SERIAL PRIMARY KEY,
  "order_id" TEXT NOT NULL,
  "brand" TEXT NOT NULL,
  "marketplace" TEXT NOT NULL,
  "listing_json" JSONB NOT NULL,
  "order_json" JSONB NOT NULL,
  "cart_items" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "added_to_cart" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "error_message" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "AddToCartOrder_order_id_key" ON "AddToCartOrder"("order_id")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_brand_idx" ON "AddToCartOrder"("brand")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_marketplace_idx" ON "AddToCartOrder"("marketplace")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_added_to_cart_idx" ON "AddToCartOrder"("added_to_cart")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_status_idx" ON "AddToCartOrder"("status")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_created_at_idx" ON "AddToCartOrder"("created_at")`,
];

const prisma = new PrismaClient();
try {
  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt);
    console.log('OK:', stmt.slice(0, 70).replace(/\s+/g, ' ') + '…');
  }
  console.log('AddToCartOrder ready on Giga DB');
} catch (e) {
  console.error(e);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
