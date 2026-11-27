/**
 * Step 4 — Checkout on Homelegance (proceed / place order / capture docs).
 *
 * Stub for now: dry-run plans checkout; live run is not wired yet
 * (selectors / proceed flow to be filled when you are ready to test).
 *
 * Doc URLs stay in listingJson / orderJson — this step can later attach
 * Homelegance confirmation refs into cartItems or return payload only.
 */
import { getBrowserSession } from './step_1_login.service.js';

/**
 * @param {{ cartItems?: Array, dryRun?: boolean, orderJson?: object, listingJson?: object }} opts
 */
export async function runStep4Checkout(opts = {}) {
  const { cartItems = [], dryRun = false, orderJson = null, listingJson = null } = opts;

  const result = {
    step: 4,
    name: 'checkout',
    success: false,
    dryRun: Boolean(dryRun),
    checkout: null,
    error: null,
  };

  const readyItems = cartItems.filter(
    (i) => i.status === 'added' || i.status === 'planned'
  );

  if (dryRun) {
    result.success = readyItems.length > 0;
    result.checkout = {
      planned: true,
      itemCount: readyItems.length,
      lines: readyItems.map((i) => ({
        subSku: i.subSku,
        qty: i.qtyRequested,
        mainSku: i.mainSku,
      })),
      note: 'Dry run — checkout / proceed / download docs not executed',
      // Docs remain in orderJson / listingJson by design
      hasOrderJson: Boolean(orderJson),
      hasListingJson: Boolean(listingJson),
    };
    if (!result.success) {
      result.error = 'Dry run — no cart lines ready for checkout';
    }
    return result;
  }

  const { page } = getBrowserSession();
  if (!page) {
    result.error = 'No browser session — run Step 1 login first';
    return result;
  }

  if (!readyItems.length) {
    result.error = 'No successfully added cart items to checkout';
    return result;
  }

  // TODO: implement live checkout (cart → proceed → confirmation → docs)
  // Not running live automation until you ask.
  result.error =
    'Step 4 live checkout is not implemented yet — use dryRun or implement proceed/docs flow';
  result.checkout = {
    planned: false,
    itemCount: readyItems.length,
    note: 'Live checkout blocked until selectors are confirmed',
  };
  return result;
}
