/** Allowed Homelegance automate actions (POST body). */

export const ACTION_ADD_TO_CART = 'add_to_cart';
export const ACTION_PLACE_ORDER = 'place_order';
export const ACTION_FETCH_PDF = 'fetch_pdf';

export const ALL_ACTIONS = [ACTION_ADD_TO_CART, ACTION_PLACE_ORDER, ACTION_FETCH_PDF];

/**
 * Normalize user POST options into ordered unique actions.
 * Accepts:
 *   - actions: ['add_to_cart','place_order','fetch_pdf']
 *   - action: 'add_to_cart' | 'place_order' | 'fetch_pdf'  (legacy)
 *   - run: { add_to_cart?: bool, place_order?: bool, fetch_pdf?: bool }
 * place_order implies cart — drops redundant add_to_cart.
 */
export function normalizeActions(body = {}) {
  const out = [];
  const push = (a) => {
    const v = String(a || '')
      .trim()
      .toLowerCase()
      .replace(/-/g, '_');
    if (v === 'brand_pdf' || v === 'pdf') {
      if (!out.includes(ACTION_FETCH_PDF)) out.push(ACTION_FETCH_PDF);
      return;
    }
    if (ALL_ACTIONS.includes(v) && !out.includes(v)) out.push(v);
  };

  if (Array.isArray(body.actions)) {
    for (const a of body.actions) push(a);
  } else if (body.run && typeof body.run === 'object') {
    if (body.run.add_to_cart || body.run.addToCart) push(ACTION_ADD_TO_CART);
    if (body.run.place_order || body.run.placeOrder) push(ACTION_PLACE_ORDER);
    if (body.run.fetch_pdf || body.run.fetchPdf || body.run.brand_pdf) push(ACTION_FETCH_PDF);
  } else if (body.action != null) {
    push(body.action);
  }

  // place_order already does cart
  if (out.includes(ACTION_PLACE_ORDER)) {
    return out.filter((a) => a !== ACTION_ADD_TO_CART);
  }
  return out;
}

export function actionsNeedBrowser(actions) {
  return (
    actions.includes(ACTION_ADD_TO_CART) ||
    actions.includes(ACTION_PLACE_ORDER) ||
    actions.includes(ACTION_FETCH_PDF)
  );
}
