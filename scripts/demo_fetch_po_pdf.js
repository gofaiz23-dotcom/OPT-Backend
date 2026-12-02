/**
 * Demo: login → Open Orders → search Purchase Order # → Download column PDF (salesOrder2)
 * Usage: node scripts/demo_fetch_po_pdf.js NG-CA695829585
 */
import 'dotenv/config';
import { runFetchSalesOrderPdf } from '../src/services/homelegance/step_4_checkout.service.js';

const po = String(process.argv[2] || 'NG-CA695829585').trim();

console.log('[demo] Fetching PDF for Purchase Order #', po);
console.log('[demo] Browser should open (HEADLESS=false) — login → Open Orders → Search → Download column PDF');

const result = await runFetchSalesOrderPdf({
  purchaseOrder: po,
  marketplace: 'Amazon', // CA → AZ not used when purchaseOrder is passed explicitly
  orderJson: { orderNo: po.replace(/^[A-Z]+-/, '') },
});

console.log('[demo] result:', JSON.stringify(result, null, 2));
process.exit(result.success ? 0 : 1);
