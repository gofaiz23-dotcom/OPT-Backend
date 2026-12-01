/**
 * Create Status on Giga DB only (CREATE IF NOT EXISTS — no drops).
 * Usage: node scripts/create_status_table_giga.js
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
  `CREATE TABLE IF NOT EXISTS "Status" (
  "id" SERIAL PRIMARY KEY,
  "order_id" TEXT NOT NULL,
  "brand" TEXT NOT NULL,
  "marketplace" TEXT NOT NULL,
  "add_to_cart_status" TEXT NOT NULL DEFAULT 'pending',
  "place_order_status" TEXT NOT NULL DEFAULT 'pending',
  "download_purchase_order_doc_status" TEXT NOT NULL DEFAULT 'pending',
  "download_docs_status" TEXT NOT NULL DEFAULT 'pending',
  "add_to_queue_status" TEXT NOT NULL DEFAULT 'pending',
  "success" BOOLEAN,
  "error_step" TEXT,
  "error_message" TEXT,
  "user_id" INTEGER,
  "user_email" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE INDEX IF NOT EXISTS "Status_order_id_idx" ON "Status"("order_id")`,
  `CREATE INDEX IF NOT EXISTS "Status_brand_idx" ON "Status"("brand")`,
  `CREATE INDEX IF NOT EXISTS "Status_marketplace_idx" ON "Status"("marketplace")`,
  `CREATE INDEX IF NOT EXISTS "Status_success_idx" ON "Status"("success")`,
  `CREATE INDEX IF NOT EXISTS "Status_user_id_idx" ON "Status"("user_id")`,
  `CREATE INDEX IF NOT EXISTS "Status_created_at_idx" ON "Status"("created_at")`,
];

const prisma = new PrismaClient();
try {
  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt);
    console.log('OK:', stmt.slice(0, 70).replace(/\s+/g, ' ') + '…');
  }
  console.log('Status table ready on Giga DB');
} catch (e) {
  console.error(e);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
