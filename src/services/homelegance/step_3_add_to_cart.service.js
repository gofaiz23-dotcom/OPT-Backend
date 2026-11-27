/**
 * Step 3 — Add products to Homelegance cart (qty from order).
 *
 * Real Shop LA flow after Add to Cart:
 *   1) Dialog: warehouse OOS / remote stock / "Would you like to back order?" → click Yes
 *   2) Dialog: "Added Successfully." + prices → click "Go to Order"
 *   (Go to Order = Unsubmitted Orders / cart — not checkout/purchase)
 *
 * Product page:
 *   - Qty: #quantity
 *   - Button: button[onclick*="addToCart_singlemodel"]
 */
import { getPageLoadMs } from '../../config/homelegance/settings.js';
import { absUrl } from '../../utils/homelegance/urls.js';
import { getBrowserSession } from './step_1_login.service.js';

const ADD_BTN = 'button[onclick*="addToCart_singlemodel"]';

async function dismissOverlays(page) {
  const closers = [
    '.popup-ann_top_icon',
    '.popup-ann .cursor-pointer',
    'button.btn-close',
    '[data-bs-dismiss="modal"]',
    '.modal.show .btn-close',
  ];
  for (const sel of closers) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        await loc.click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(200);
      }
    } catch {
      /* ignore */
    }
  }
}

async function setQuantityOnPage(page, qty) {
  const n = Math.max(1, Number(qty) || 1);
  const selectors = [
    'input#quantity',
    'input[name="modal_quantity"]:visible',
    'input[id^="quantity_"]:visible',
    'input[name="quantity"]',
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      if (!(await loc.isVisible().catch(() => false))) continue;
      await loc.click({ timeout: 3000 });
      await loc.fill('');
      await loc.fill(String(n));
      await loc.blur().catch(() => {});
      await page
        .evaluate((val) => {
          const hide = document.querySelector(
            '#hide_quantity, #hide_quantity_110100, input[id^="hide_quantity"]'
          );
          if (hide) hide.value = String(val);
          const q = document.querySelector('#quantity');
          if (q) q.value = String(val);
        }, n)
        .catch(() => {});
      return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

async function clickRealAddToCart(page) {
  try {
    await page.waitForSelector(ADD_BTN, { state: 'attached', timeout: 15000 });
  } catch {
    return false;
  }

  const btn = page.locator(ADD_BTN).first();
  if ((await btn.count()) === 0) return false;

  try {
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ timeout: 8000 });
    return true;
  } catch {
    return page.evaluate(() => {
      const el = document.querySelector('button[onclick*="addToCart_singlemodel"]');
      if (!el) return false;
      el.click();
      return true;
    });
  }
}

async function clickVisibleButton(page, texts, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const names = Array.isArray(texts) ? texts : [texts];

  while (Date.now() < deadline) {
    for (const text of names) {
      const candidates = [
        `.ui-dialog:visible button:has-text("${text}")`,
        `.ui-dialog:visible .ui-button:has-text("${text}")`,
        `.ui-dialog-buttonset button:has-text("${text}")`,
        `button:has-text("${text}")`,
        `a:has-text("${text}")`,
        `input[type="button"][value="${text}"]`,
        `input[type="submit"][value="${text}"]`,
      ];
      for (const sel of candidates) {
        try {
          const loc = page.locator(sel).first();
          if ((await loc.count()) === 0) continue;
          if (!(await loc.isVisible().catch(() => false))) continue;
          await loc.click({ timeout: 4000 });
          await page.waitForTimeout(500);
          return text;
        } catch {
          /* try next */
        }
      }
    }
    await page.waitForTimeout(300);
  }
  return null;
}

async function dialogText(page) {
  return page
    .evaluate(() => {
      const nodes = [
        ...document.querySelectorAll(
          '.ui-dialog:not([style*="display: none"]) .ui-dialog-content, .ui-dialog.ui-front:not([style*="display: none"]), #message_tips_alert, #model_inquiry_tips'
        ),
      ];
      return nodes
        .map((n) => (n.innerText || '').trim())
        .filter(Boolean)
        .join('\n---\n')
        .slice(0, 2000);
    })
    .catch(() => '');
}

function parseMoney(text, patterns) {
  for (const re of patterns) {
    const m = String(text || '').match(re);
    if (m) {
      const n = parseFloat(String(m[1]).replace(/,/g, ''));
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/** Prices from Homelegance "Added Successfully" dialog text. */
function parseDialogPrices(text) {
  const raw = String(text || '');
  return {
    unitPrice: parseMoney(raw, [
      /unit\s*price[:\s]*\$?\s*([\d,]+\.?\d*)/i,
      /item\s*price[:\s]*\$?\s*([\d,]+\.?\d*)/i,
      /(?<!total\s)price[:\s]*\$?\s*([\d,]+\.?\d*)/i,
    ]),
    totalPrice: parseMoney(raw, [
      /total\s*price[:\s]*\$?\s*([\d,]+\.?\d*)/i,
      /total[:\s]*\$?\s*([\d,]+\.?\d*)/i,
    ]),
    surchargeFee: parseMoney(raw, [/surcharge(?:\s*fee)?[:\s]*\$?\s*([\d,]+\.?\d*)/i]),
    dialogSnippet: raw.replace(/\s+/g, ' ').trim().slice(0, 280) || null,
  };
}

/** Unit price on Homelegance product page before add. */
async function scrapeProductPagePrice(page) {
  return page
    .evaluate(() => {
      const pick = (el) => {
        if (!el) return null;
        const t = (el.innerText || el.textContent || el.value || '').trim();
        const m = t.match(/\$?\s*([\d,]+\.?\d*)/);
        if (!m) return null;
        const amount = parseFloat(m[1].replace(/,/g, ''));
        if (!Number.isFinite(amount)) return null;
        return { amount, raw: t.slice(0, 80) };
      };
      const sels = [
        '#product_price',
        '#selling_price',
        '.product-price',
        '.selling-price',
        '.price-box .price',
        '.price',
        '[class*="product"][class*="price"]',
        'span[id*="price"]',
      ];
      for (const sel of sels) {
        const hit = pick(document.querySelector(sel));
        if (hit) return hit;
      }
      return null;
    })
    .catch(() => null);
}

/**
 * Two product flows after Add to Cart:
 *
 * A) Two modals (transfer / back-order needed):
 *    1) "Would you like to back order?" → Yes
 *    2) "Added Successfully." + prices → Go to Order
 *
 * B) One modal (in stock / already ok):
 *    1) "Added Successfully." + prices → Go to Order only
 */
async function handlePostAddDialogs(page) {
  const deadline = Date.now() + 20000;
  let sawBackOrder = false;
  let clickedYes = false;
  let successPrices = null;

  while (Date.now() < deadline) {
    const text = await dialogText(page);
    const lower = text.toLowerCase();

    const isSuccess =
      /added successfully/i.test(text) ||
      /total price/i.test(text) ||
      /surcharge fee/i.test(text);
    const isBackOrder =
      /would you like to back order/i.test(text) ||
      (/remote warehouse/i.test(text) && /out of stock/i.test(text)) ||
      (/transfer/i.test(text) && /warehouse/i.test(text));

    // Flow B (or step 2 of A): success modal → Go to Order
    if (isSuccess) {
      successPrices = parseDialogPrices(text);
      console.log(
        `[Homelegance step3] success modal (backOrder=${sawBackOrder ? 'yes' : 'skipped'}) → Go to Order`
      );
      const goClicked = await clickVisibleButton(
        page,
        ['Go to Order', 'Go To Order', 'Go to order'],
        { timeoutMs: 10000 }
      );
      if (goClicked) {
        await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(600);
      }
      return {
        flow: sawBackOrder || clickedYes ? 'two_modals' : 'one_modal',
        backOrder: clickedYes ? 'yes' : sawBackOrder ? 'seen_no_click' : 'none',
        goToOrder: goClicked ? 'clicked' : 'missing',
        addedOk: Boolean(goClicked),
        prices: successPrices,
      };
    }

    // Flow A step 1: back-order modal → Yes
    if (isBackOrder && !clickedYes) {
      sawBackOrder = true;
      const yes = await clickVisibleButton(page, ['Yes', 'YES'], { timeoutMs: 5000 });
      if (yes) {
        clickedYes = true;
        console.log(`[Homelegance step3] back-order modal → clicked Yes`);
        await page.waitForTimeout(800);
        continue;
      }
    }

    // Buttons may appear before text is fully readable
    const goNow = page.locator(
      '.ui-dialog:visible button:has-text("Go to Order"), .ui-dialog:visible a:has-text("Go to Order"), button:has-text("Go to Order")'
    );
    if ((await goNow.count()) > 0 && (await goNow.first().isVisible().catch(() => false))) {
      if (!successPrices && text) successPrices = parseDialogPrices(text);
      await goNow.first().click({ timeout: 4000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(600);
      return {
        flow: clickedYes ? 'two_modals' : 'one_modal',
        backOrder: clickedYes ? 'yes' : 'none',
        goToOrder: 'clicked',
        addedOk: true,
        prices: successPrices,
      };
    }

    const yesBtn = page.locator(
      '.ui-dialog:visible button:has-text("Yes"), .ui-dialog-buttonset button:has-text("Yes")'
    );
    if (
      !clickedYes &&
      (await yesBtn.count()) > 0 &&
      (await yesBtn.first().isVisible().catch(() => false))
    ) {
      // Prefer Yes only if dialog looks like back-order (avoid random Yes)
      if (isBackOrder || /stock/i.test(lower) || !lower) {
        await yesBtn.first().click({ timeout: 4000 }).catch(() => {});
        clickedYes = true;
        sawBackOrder = true;
        console.log(`[Homelegance step3] clicked Yes (visible button)`);
        await page.waitForTimeout(800);
      }
    }

    await page.waitForTimeout(400);
  }

  // Last chance: Go to Order
  const goFallback = await clickVisibleButton(
    page,
    ['Go to Order', 'Go To Order', 'Go to order'],
    { timeoutMs: 4000 }
  );
  return {
    flow: clickedYes ? 'two_modals' : 'unknown',
    backOrder: clickedYes ? 'yes' : 'none',
    goToOrder: goFallback ? 'clicked' : 'missing',
    addedOk: Boolean(goFallback),
    prices: successPrices,
    error: goFallback ? null : 'No success / back-order dialog after Add to Cart',
  };
}

async function addProductToCart(page, { subUrl, qtyRequested, pageTimeout }) {
  const url = absUrl(subUrl);
  if (!url) {
    return { qtyAdded: 0, error: 'missing subUrl' };
  }

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: pageTimeout });
  await page.waitForTimeout(600);
  await dismissOverlays(page);

  await page.reload({ waitUntil: 'domcontentloaded', timeout: pageTimeout });
  await page.waitForTimeout(600);
  await dismissOverlays(page);

  const pagePrice = await scrapeProductPagePrice(page);

  const qtySet = await setQuantityOnPage(page, qtyRequested);
  if (!qtySet) {
    console.warn(`[Homelegance step3] #quantity not found on ${url} — continuing with default qty`);
  }

  const clicked = await clickRealAddToCart(page);
  if (!clicked) {
    const debug = await page
      .evaluate(() => {
        const btns = [...document.querySelectorAll('button')].filter((b) =>
          /add to cart/i.test(b.innerText || '')
        );
        return {
          url: location.href,
          buttons: btns.map((b) => ({
            id: b.id,
            onclick: (b.getAttribute('onclick') || '').slice(0, 120),
            w: b.offsetWidth,
            h: b.offsetHeight,
          })),
        };
      })
      .catch(() => null);
    console.error('[Homelegance step3] Add to Cart not found', debug);
    return {
      qtyAdded: 0,
      error: 'Add to Cart button not found (need button[onclick*=addToCart_singlemodel])',
      pagePrice,
    };
  }

  const dialogs = await handlePostAddDialogs(page);
  console.log(`[Homelegance step3] post-add`, dialogs, `qty=${qtyRequested} url=${url}`);

  const dialogPrices = dialogs.prices || null;
  const unitPrice = dialogPrices?.unitPrice ?? pagePrice?.amount ?? null;
  const totalPrice =
    dialogPrices?.totalPrice ??
    (unitPrice != null ? Number((unitPrice * qtyRequested).toFixed(2)) : null);

  if (!dialogs.addedOk) {
    return {
      qtyAdded: 0,
      error: dialogs.error || 'Add to cart dialog failed (expected Yes and/or Go to Order)',
      dialogs,
      pagePrice,
      unitPrice,
      totalPrice,
      surchargeFee: dialogPrices?.surchargeFee ?? null,
    };
  }

  return {
    qtyAdded: qtyRequested,
    error: null,
    dialogs,
    pagePrice,
    unitPrice,
    totalPrice,
    surchargeFee: dialogPrices?.surchargeFee ?? null,
    dialogSnippet: dialogPrices?.dialogSnippet ?? null,
  };
}

/**
 * @param {{ products: Array, dryRun?: boolean }} opts
 */
export async function runStep3AddToCart(opts = {}) {
  const { products = [], dryRun = false } = opts;
  const cartItems = [];

  const result = {
    step: 3,
    name: 'add_to_cart',
    success: false,
    dryRun: Boolean(dryRun),
    cartItems,
    error: null,
  };

  const toAdd = products.filter((p) => p.status === 'found' || p.status === 'pending');

  if (dryRun) {
    for (const p of products) {
      if (p.status === 'not_found') {
        cartItems.push({ ...p, qtyAdded: 0, status: 'not_found' });
        continue;
      }
      cartItems.push({
        subSku: p.subSku,
        qtyRequested: p.qtyRequested,
        qtyAdded: 0,
        mainSku: p.mainSku,
        subUrl: p.subUrl,
        status: 'planned',
        error: null,
        message: `Dry run — would add qty ${p.qtyRequested} via ${p.subUrl || 'missing subUrl'}`,
      });
    }
    result.success = toAdd.length > 0 && toAdd.every((p) => p.subUrl);
    if (!result.success) result.error = 'Dry run — nothing to add or missing subUrl';
    return result;
  }

  const { page } = getBrowserSession();
  if (!page) {
    result.error = 'No browser session — run Step 1 login first';
    for (const p of products) {
      cartItems.push({ ...p, qtyAdded: 0, status: 'failed', error: result.error });
    }
    return result;
  }

  const pageTimeout = getPageLoadMs();

  // Same set URL for multiple parts → add once (set page), don't triple-add
  const seenUrls = new Set();

  for (const p of products) {
    if (p.status === 'not_found') {
      cartItems.push({
        subSku: p.subSku,
        qtyRequested: p.qtyRequested,
        qtyAdded: 0,
        mainSku: null,
        subUrl: null,
        status: 'not_found',
        error: p.error,
      });
      continue;
    }

    const item = {
      subSku: p.subSku,
      qtyRequested: p.qtyRequested,
      qtyAdded: 0,
      mainSku: p.mainSku,
      subUrl: p.subUrl,
      status: 'pending',
      error: null,
      unitPrice: null,
      totalPrice: null,
      surchargeFee: null,
      currency: 'USD',
    };

    const urlKey = String(p.subUrl || '')
      .trim()
      .toLowerCase()
      .replace(/\/$/, '');

    if (urlKey && seenUrls.has(urlKey)) {
      item.qtyAdded = item.qtyRequested;
      item.status = 'added';
      item.error = null;
      item.message = 'Same product page already added this run (shared set URL)';
      cartItems.push(item);
      continue;
    }

    try {
      const addResult = await addProductToCart(page, {
        subUrl: p.subUrl,
        qtyRequested: p.qtyRequested,
        pageTimeout,
      });
      item.qtyAdded = addResult.qtyAdded;
      item.unitPrice = addResult.unitPrice ?? null;
      item.totalPrice = addResult.totalPrice ?? null;
      item.surchargeFee = addResult.surchargeFee ?? null;
      if (addResult.dialogSnippet) item.dialogSnippet = addResult.dialogSnippet;
      if (addResult.error) {
        item.status = addResult.qtyAdded > 0 ? 'partial' : 'failed';
        item.error = addResult.error;
      } else if (item.qtyAdded >= item.qtyRequested) {
        item.status = 'added';
        if (urlKey) seenUrls.add(urlKey);
      } else {
        item.status = 'partial';
        item.error = `added ${item.qtyAdded} of ${item.qtyRequested}`;
      }
    } catch (err) {
      item.status = 'failed';
      item.error = err.message || String(err);
    }

    cartItems.push(item);
  }

  const allOk = cartItems.every((i) => i.status === 'added' && i.qtyAdded >= i.qtyRequested);
  const anyOk = cartItems.some((i) => i.qtyAdded > 0);
  result.success = allOk;
  if (!allOk) {
    result.error = anyOk
      ? 'Partial add to cart'
      : cartItems
          .filter((i) => i.status !== 'added')
          .map((i) => `${i.subSku}: ${i.error || i.status}`)
          .join('; ') || 'Add to cart failed';
  }
  return result;
}
