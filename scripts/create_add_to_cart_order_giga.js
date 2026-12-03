/**
 * Create / migrate AddToCartOrder on Giga DB (CREATE IF NOT EXISTS + ALTERs — no drops of whole table).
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

const createTable = `CREATE TABLE IF NOT EXISTS "AddToCartOrder" (
  "id" SERIAL PRIMARY KEY,
  "order_id" TEXT NOT NULL,
  "brand" TEXT NOT NULL,
  "marketplace" TEXT NOT NULL,
  "mpn" TEXT,
  "sku" TEXT,
  "is_combo" BOOLEAN NOT NULL DEFAULT false,
  "warehouses" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "carriers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "tracking_numbers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "current_action" TEXT,
  "error_message" TEXT,
  "user_id" TEXT,
  "user_email" TEXT,
  "user_name" TEXT,
  "add_to_cart_json" TEXT,
  "place_order_json" TEXT,
  "fetch_pdf_json" TEXT,
  "add_to_cart_status" TEXT NOT NULL DEFAULT 'pending',
  "place_order_status" TEXT NOT NULL DEFAULT 'pending',
  "fetch_pdf_status" TEXT NOT NULL DEFAULT 'pending',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

const alters = [
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "mpn" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "sku" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "is_combo" BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "warehouses" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "carriers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "tracking_numbers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "current_action" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "error_message" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "user_id" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "user_email" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "user_name" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "add_to_cart_json" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "place_order_json" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "fetch_pdf_json" TEXT`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "add_to_cart_status" TEXT NOT NULL DEFAULT 'pending'`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "place_order_status" TEXT NOT NULL DEFAULT 'pending'`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "fetch_pdf_status" TEXT NOT NULL DEFAULT 'pending'`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
  `ALTER TABLE "AddToCartOrder" ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
];

const indexes = [
  `CREATE UNIQUE INDEX IF NOT EXISTS "AddToCartOrder_order_id_key" ON "AddToCartOrder"("order_id")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_brand_idx" ON "AddToCartOrder"("brand")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_marketplace_idx" ON "AddToCartOrder"("marketplace")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_mpn_idx" ON "AddToCartOrder"("mpn")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_sku_idx" ON "AddToCartOrder"("sku")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_user_id_idx" ON "AddToCartOrder"("user_id")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_user_email_idx" ON "AddToCartOrder"("user_email")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_add_to_cart_status_idx" ON "AddToCartOrder"("add_to_cart_status")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_place_order_status_idx" ON "AddToCartOrder"("place_order_status")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_fetch_pdf_status_idx" ON "AddToCartOrder"("fetch_pdf_status")`,
  `CREATE INDEX IF NOT EXISTS "AddToCartOrder_created_at_idx" ON "AddToCartOrder"("created_at")`,
];

const prisma = new PrismaClient();

async function columnExists(name) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'AddToCartOrder' AND column_name = $1
     LIMIT 1`,
    name
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function run(stmt) {
  await prisma.$executeRawUnsafe(stmt);
  console.log('OK:', stmt.slice(0, 70).replace(/\s+/g, ' ') + '…');
}

try {
  await run(createTable);
  for (const stmt of alters) await run(stmt);
  for (const stmt of indexes) await run(stmt);

  if (await columnExists('cart_items')) {
    await prisma.$executeRawUnsafe(`
      UPDATE "AddToCartOrder"
      SET "add_to_cart_json" = COALESCE("add_to_cart_json", "cart_items"::text)
      WHERE "add_to_cart_json" IS NULL AND "cart_items" IS NOT NULL
    `);
    console.log('OK: migrated cart_items → add_to_cart_json');
  }

  if (await columnExists('order_json')) {
    await prisma.$executeRawUnsafe(`
      UPDATE "AddToCartOrder"
      SET "fetch_pdf_json" = COALESCE(
        "fetch_pdf_json",
        CASE
          WHEN "order_json" ? 'homeleganceOrder'
          THEN ("order_json"->'homeleganceOrder')::text
          ELSE NULL
        END
      )
      WHERE "fetch_pdf_json" IS NULL AND "order_json" IS NOT NULL
    `);
    console.log('OK: migrated order_json.homeleganceOrder → fetch_pdf_json');
  }

  if (await columnExists('status')) {
    const hasAdded = await columnExists('added_to_cart');
    await prisma.$executeRawUnsafe(`
      UPDATE "AddToCartOrder" SET
        "add_to_cart_status" = CASE
          WHEN ${hasAdded ? `COALESCE("added_to_cart", false) = true OR ` : ''}"status" IN ('cart_ready','order_placed','rehearsal_ok') THEN 'success'
          WHEN "status" IN ('failed','partial','dry_run_partial') THEN 'failed'
          WHEN "status" = 'adding' THEN 'running'
          ELSE COALESCE(NULLIF("add_to_cart_status",''), 'pending')
        END,
        "place_order_status" = CASE
          WHEN "status" = 'order_placed' THEN 'success'
          ELSE COALESCE(NULLIF("place_order_status",''), 'pending')
        END
    `);
    console.log('OK: migrated status → action statuses');
  }

  for (const col of ['listing_json', 'order_json', 'cart_items', 'added_to_cart', 'status']) {
    if (await columnExists(col)) {
      await prisma.$executeRawUnsafe(`ALTER TABLE "AddToCartOrder" DROP COLUMN IF EXISTS "${col}"`);
      console.log(`OK: dropped ${col}`);
    }
  }

  await prisma.$executeRawUnsafe(`DROP INDEX IF EXISTS "AddToCartOrder_added_to_cart_idx"`);
  await prisma.$executeRawUnsafe(`DROP INDEX IF EXISTS "AddToCartOrder_status_idx"`);

  console.log('AddToCartOrder ready on Giga DB');
} catch (e) {
  console.error(e);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
