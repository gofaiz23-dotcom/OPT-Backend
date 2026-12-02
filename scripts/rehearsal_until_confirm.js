/**
 * Browser rehearsal (no DB): login → Batch Input → checkout → STOP before Confirm Order.
 * Does NOT place the order. Leaves browser open ~90s for you to look.
 *
 * Usage: node scripts/rehearsal_until_confirm.js
 */
import '../src/config/loadEnv.js';

process.env.HOMELEGANCE_SCRAPE_HEADLESS = 'false';
process.env.HOMELEGANCE_SCRAPE_OPEN_BROWSER = 'on';

import {
  runStep1Login,
  closeBrowserSession,
} from '../src/services/homelegance/step_1_login.service.js';
import { runStep3AddToCart } from '../src/services/homelegance/step_3_add_to_cart.service.js';
import { runStep4Checkout } from '../src/services/homelegance/step_4_checkout.service.js';

const orderJson = {
  orderNo: `REHEARSE-${Date.now()}`,
  recipientInfo: {
    shipToName: 'Rehearsal Test',
    shipToPhone: '0000000000',
    city: 'Los Angeles',
    state: 'CA',
    zipCode: '90001',
    country: 'US',
  },
};

const products = [
  {
    subSku: '1645WH-4',
    qtyRequested: 1,
    mainSku: '1645WH-4',
    subUrl: null,
    status: 'found',
    error: null,
  },
];

console.log('=== REHEARSAL (browser open, stop before Confirm Order) ===');
console.log('Product:', products[0].subSku, 'x', products[0].qtyRequested);

const step1 = await runStep1Login({ dryRun: false });
console.log('step1', { success: step1.success, error: step1.error });
if (!step1.success) {
  process.exit(1);
}

const step3 = await runStep3AddToCart({ products, dryRun: false });
console.log('step3', {
  success: step3.success,
  error: step3.error,
  items: step3.cartItems?.map((i) => `${i.subSku}@${i.qtyAdded}:${i.status}`),
});

const step4 = await runStep4Checkout({
  cartItems: step3.cartItems,
  dryRun: false,
  stopBeforeConfirm: true,
  orderJson,
  listingJson: { productCounts: { '1645WH-4': 1 } },
});
console.log('step4', {
  success: step4.success,
  error: step4.error,
  stoppedBeforeConfirm: step4.checkout?.stoppedBeforeConfirm,
  note: step4.checkout?.note,
  finalUrl: step4.checkout?.finalUrl,
  shipping: step4.checkout?.shipping,
});

console.log('\nBrowser stays open 90s — look at Confirm Order page (NOT clicked).');
await new Promise((r) => setTimeout(r, 90000));
await closeBrowserSession();
console.log('Browser closed. Done.');
