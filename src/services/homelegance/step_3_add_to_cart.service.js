/**
 * Step 3 — Add lines via Shop LA **Batch Input** (Create Orders).
 *
 * Flow:
 *   1) Open Create Orders (/nmember/shopOrderManage.htm)
 *   2) Click **Batch Input** → paste MODEL + QTY lines → confirm
 *   3) Fallback: type into Model/Qty grid rows
 *   4) Handle back-order Yes dialogs if they appear
 *   5) Scrape prices from the grid
 *   6) If a grid row shows **Out of stock** → open product (subUrl / SKU search),
 *      check Santa Fe Springs + Remote Warehouse Stock; proceed only if either has qty
 *   7) **Save Order** (checkout = step 4)
 */
import { getPageLoadMs, getSiteOrigin } from '../../config/homelegance/settings.js';
import { absUrl } from '../../utils/homelegance/urls.js';
import { getBrowserSession } from './step_1_login.service.js';

/** Short settle waits (was 2.5–4s; that made Qty feel ~30s). */
const SLOW_MS = 600;

async function pause(page, ms = SLOW_MS) {
  await page.waitForTimeout(ms);
}

async function clickVisibleButton(page, texts, { timeoutMs = 20000, scope = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  const names = Array.isArray(texts) ? texts : [texts];
  const root = scope || page;

  while (Date.now() < deadline) {
    for (const text of names) {
      const candidates = [
        `.el-dialog__wrapper:visible .el-button--primary:has-text("${text}")`,
        `.el-dialog:visible .el-button--primary:has-text("${text}")`,
        `.el-dialog__wrapper:visible button:has-text("${text}")`,
        `.el-dialog:visible button:has-text("${text}")`,
        `.ui-dialog:visible .ui-dialog-buttonset button:has-text("${text}")`,
        `.ui-dialog:visible button:has-text("${text}")`,
        `.ui-dialog:visible .ui-button:has-text("${text}")`,
        `button:has-text("${text}")`,
        `a:has-text("${text}")`,
        `input[type="button"][value="${text}"]`,
        `input[type="submit"][value="${text}"]`,
      ];
      for (const sel of candidates) {
        try {
          const loc = root.locator(sel).first();
          if ((await loc.count()) === 0) continue;
          if (!(await loc.isVisible().catch(() => false))) continue;
          if (await loc.isDisabled().catch(() => false)) continue;
          await loc.scrollIntoViewIfNeeded().catch(() => {});
          await loc.click({ timeout: 5000 });
          await pause(page, 350);
          return text;
        } catch {
          /* next */
        }
      }
    }
    await pause(page, 250);
  }
  return null;
}

async function dismissOverlays(page) {
  const closers = [
    '.popup-ann_top_icon',
    'button.btn-close',
    '[data-bs-dismiss="modal"]',
    '.modal.show .btn-close',
  ];
  for (const sel of closers) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        await loc.click({ timeout: 1500 }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }
}

/** Handle back-order / transfer Yes dialogs after batch resolve. */
async function handleStockDialogs(page, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let clickedYes = 0;
  while (Date.now() < deadline) {
    const text = await page
      .evaluate(() => {
        const nodes = [
          ...document.querySelectorAll(
            '.ui-dialog:not([style*="display: none"]) .ui-dialog-content, .ui-dialog.ui-front:not([style*="display: none"])'
          ),
        ];
        return nodes.map((n) => (n.innerText || '').trim()).join('\n');
      })
      .catch(() => '');
    const lower = String(text || '').toLowerCase();
    const needsYes =
      /would you like to back order/i.test(text) ||
      (/remote warehouse/i.test(text) && /out of stock/i.test(text)) ||
      (/transfer/i.test(text) && /warehouse/i.test(text));
    if (needsYes) {
      const yes = await clickVisibleButton(page, ['Yes', 'YES'], { timeoutMs: 4000 });
      if (yes) {
        clickedYes += 1;
        await pause(page, 600);
        continue;
      }
    }
    if (/added successfully|total price|surcharge fee/i.test(lower)) {
      await clickVisibleButton(page, ['OK', 'Ok', 'Close', 'Go to Order'], { timeoutMs: 4000 });
      await pause(page, 400);
      break;
    }
    if (!text) break;
    await pause(page, 300);
  }
  return { clickedYes };
}

async function waitForDialogOpen(page, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await page
      .locator(
        '.ui-dialog:visible, .el-dialog__wrapper:visible, .el-dialog:visible, .modal.show, [role="dialog"]:visible'
      )
      .count()
      .catch(() => 0);
    if (open > 0) return true;
    const ta = page.locator('textarea:visible').first();
    if ((await ta.count()) > 0 && (await ta.isVisible().catch(() => false))) return true;
    await pause(page, 600);
  }
  return false;
}

async function waitForDialogClosed(page, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await page
      .evaluate(() => {
        const dialogs = [
          ...document.querySelectorAll('.ui-dialog, .el-dialog__wrapper, .el-dialog, .modal.show, [role="dialog"]'),
        ];
        return dialogs.some((d) => {
          const style = window.getComputedStyle(d);
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            (d.offsetParent !== null || style.opacity !== '0')
          );
        });
      })
      .catch(() => false);
    if (!open) return true;
    await pause(page, 700);
  }
  return false;
}

/** Snapshot visible dialog controls (debug when OK is hard to find). */
async function listDialogButtons(page) {
  return page
    .evaluate(() => {
      const roots = [
        ...document.querySelectorAll('.el-dialog__wrapper'),
        ...document.querySelectorAll('.el-dialog'),
        ...document.querySelectorAll('.ui-dialog'),
        ...document.querySelectorAll('.modal.show'),
        ...document.querySelectorAll('[role="dialog"]'),
      ].filter((d) => {
        const s = window.getComputedStyle(d);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
      return roots.flatMap((root) =>
        [
          ...root.querySelectorAll(
            'button, .ui-button, a.ui-button, .el-button, input[type="button"], input[type="submit"]'
          ),
        ].map((b) => ({
          tag: b.tagName,
          text: (b.innerText || b.value || b.getAttribute('aria-label') || '').trim().slice(0, 80),
          cls: (b.className || '').toString().slice(0, 80),
          visible: !!(b.offsetParent || b.getClientRects().length),
        }))
      );
    })
    .catch(() => []);
}

/**
 * Click OK / Submit on Batch Input popup (Element UI el-dialog or jQuery UI).
 * After OK, a stock/back-order dialog may open — that still counts as success.
 */
async function confirmAndCloseBatchDialog(page) {
  const before = await listDialogButtons(page);
  console.log('[Homelegance step3] Batch popup buttons:', JSON.stringify(before));

  // Prefer primary OK inside the dialog that still has the batch textarea
  const elOk = await page.evaluate(() => {
    const wrappers = [
      ...document.querySelectorAll('.el-dialog__wrapper'),
      ...document.querySelectorAll('.el-dialog'),
    ];
    for (const w of wrappers) {
      const s = window.getComputedStyle(w);
      if (s.display === 'none' || s.visibility === 'hidden') continue;
      if (!w.querySelector('textarea')) continue;
      const ok = [...w.querySelectorAll('button.el-button--primary, .el-button--primary')].find((b) => {
        const t = (b.innerText || '').trim();
        return /^ok$/i.test(t) && b.offsetParent !== null;
      });
      if (ok) {
        ok.click();
        return 'OK';
      }
    }
    // Any visible primary OK (topmost)
    const oks = [...document.querySelectorAll('button.el-button--primary')].filter((b) => {
      const t = (b.innerText || '').trim();
      const s = window.getComputedStyle(b);
      return /^ok$/i.test(t) && s.display !== 'none' && b.getClientRects().length > 0;
    });
    if (oks.length) {
      oks[oks.length - 1].click();
      return 'OK';
    }
    return null;
  });
  if (elOk) {
    console.log(`[Homelegance step3] Batch popup → el-dialog "${elOk}"`);
    await pause(page, 500);
    return elOk;
  }

  // Direct text clicks
  const named = await clickVisibleButton(
    page,
    ['OK', 'Ok', 'Submit', 'Confirm', 'Add', 'Apply', 'Save', 'Batch'],
    { timeoutMs: 8000 }
  );
  if (named) {
    console.log(`[Homelegance step3] Batch popup → click "${named}"`);
    await pause(page, 400);
    return named;
  }

  // Prefer buttons inside visible jQuery UI dialog / buttonset
  const dialogBtns = page.locator(
    [
      '.ui-dialog:visible .ui-dialog-buttonset button',
      '.ui-dialog:visible .ui-dialog-buttonset .ui-button',
      '.ui-dialog:visible button',
      '.ui-dialog:visible .ui-button',
      '.ui-dialog:visible input[type="button"]',
      '.ui-dialog:visible input[type="submit"]',
      '.modal.show button',
      '[role="dialog"]:visible button',
    ].join(', ')
  );
  const count = await dialogBtns.count();
  const prefer = [
    /^(ok|submit|confirm|add|save|apply|batch)$/i,
    /ok|submit|confirm|add|save|apply|batch/i,
  ];

  for (const re of prefer) {
    for (let i = 0; i < count; i++) {
      const btn = dialogBtns.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const label = (
        (await btn.innerText().catch(() => '')) ||
        (await btn.getAttribute('value')) ||
        (await btn.locator('.ui-button-text').innerText().catch(() => '')) ||
        ''
      )
        .trim()
        .replace(/\s+/g, ' ');
      if (!label || /cancel|close|×|x$/i.test(label)) continue;
      if (!re.test(label)) continue;
      console.log(`[Homelegance step3] Batch popup → click "${label}"`);
      await btn.click({ timeout: 10000 }).catch(async () => {
        await btn.click({ force: true, timeout: 5000 });
      });
      await pause(page, 400);
      return label;
    }
  }

  // Last button in buttonset is usually OK (Cancel is first)
  if (count > 0) {
    const last = dialogBtns.nth(count - 1);
    if (await last.isVisible().catch(() => false)) {
      const label = ((await last.innerText().catch(() => '')) || 'last-btn').trim();
      if (!/cancel/i.test(label)) {
        console.log(`[Homelegance step3] Batch popup → click last buttonset "${label}"`);
        await last.click({ timeout: 10000 }).catch(async () => {
          await last.click({ force: true, timeout: 5000 });
        });
        await pause(page, 400);
        return label || 'last-btn';
      }
    }
  }

  // JS fallback — include .ui-button-text and skip Cancel
  const clicked = await page.evaluate(() => {
    const roots = [
      ...document.querySelectorAll('.ui-dialog'),
      ...document.querySelectorAll('.modal.show'),
      ...document.querySelectorAll('[role="dialog"]'),
    ].filter((d) => {
      const s = window.getComputedStyle(d);
      return s.display !== 'none' && s.visibility !== 'hidden';
    });
    const isOk = (t) =>
      /^(ok|submit|confirm|add|save|apply|batch)$/i.test(t) ||
      (/ok|submit|confirm|add|save|apply|batch/i.test(t) && !/cancel/i.test(t));
    for (const root of roots) {
      const buttons = [
        ...root.querySelectorAll(
          'button, .ui-button, a.ui-button, input[type="button"], input[type="submit"]'
        ),
      ];
      for (const b of buttons) {
        const t = (
          b.innerText ||
          b.value ||
          b.querySelector?.('.ui-button-text')?.innerText ||
          ''
        )
          .trim()
          .replace(/\s+/g, ' ');
        if (!t || /cancel/i.test(t)) continue;
        if (isOk(t)) {
          b.click();
          return t;
        }
      }
      // buttonset last non-cancel
      const set = root.querySelector('.ui-dialog-buttonset');
      if (set) {
        const btns = [...set.querySelectorAll('button, .ui-button')].filter((b) => {
          const t = (b.innerText || '').trim();
          return t && !/cancel/i.test(t);
        });
        if (btns.length) {
          const b = btns[btns.length - 1];
          const t = (b.innerText || 'ok').trim();
          b.click();
          return t;
        }
      }
    }
    return null;
  });

  if (clicked) {
    console.log(`[Homelegance step3] Batch popup JS click → "${clicked}"`);
    await pause(page, 400);
    return clicked;
  }

  console.warn('[Homelegance step3] Batch popup — no OK/Submit found', before);
  return null;
}

function batchText(products) {
  // Batch Input = item codes only (one per line). Qty is set on the grid after.
  // e.g. paste "1645WH-4" then fill Qty=1 on that row
  return products
    .map((p) => String(p.subSku || '').trim())
    .filter(Boolean)
    .join('\n');
}

/** After Batch Input adds Model rows, set Qty for each product (one DOM pass). */
async function applyQtyOnGrid(page, products) {
  const wanted = products
    .map((p) => ({
      model: String(p.subSku || '').trim(),
      qty: Math.max(1, Number(p.qtyRequested) || 1),
    }))
    .filter((p) => p.model);

  const results = await page.evaluate((items) => {
    const out = [];
    const inputs = [...document.querySelectorAll('input')].filter(
      (i) =>
        i.type !== 'checkbox' &&
        i.type !== 'hidden' &&
        i.type !== 'radio' &&
        i.offsetParent !== null
    );
    for (const { model, qty } of items) {
      const want = model.toLowerCase();
      let ok = false;
      for (let i = 0; i < inputs.length; i++) {
        const val = String(inputs[i].value || '').trim();
        if (val.toLowerCase() !== want) continue;
        const row = inputs[i].closest('tr, .el-table__row') || inputs[i].parentElement;
        let qtyInput = null;
        if (row) {
          const rowInputs = [...row.querySelectorAll('input')].filter(
            (inp) => inp.type !== 'checkbox' && inp.type !== 'hidden' && inp !== inputs[i]
          );
          qtyInput = rowInputs[0] || null;
        }
        if (!qtyInput && inputs[i + 1]) qtyInput = inputs[i + 1];
        if (!qtyInput) break;
        qtyInput.focus();
        qtyInput.value = String(qty);
        qtyInput.dispatchEvent(new Event('input', { bubbles: true }));
        qtyInput.dispatchEvent(new Event('change', { bubbles: true }));
        qtyInput.blur();
        ok = true;
        break;
      }
      out.push({ model, qty, ok });
    }
    return out;
  }, wanted);

  for (const r of results) {
    console.log(`[Homelegance step3] set Qty ${r.model} → ${r.qty} (${r.ok ? 'ok' : 'miss'})`);
  }
  await pause(page, 400);
  await handleStockDialogs(page, { timeoutMs: 4000 });
  return results;
}

async function openCreateOrders(page) {
  const origin = getSiteOrigin();
  const url = `${origin}/nmember/shopOrderManage.htm?websiteId=1`;
  console.log('[Homelegance step3] open Create Orders…');
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
  await dismissOverlays(page);
  await page
    .waitForSelector('button:has-text("Batch Input"), button:has-text("Proceed to Checkout"), text=Create Orders', {
      timeout: 45000,
    })
    .catch(() => {});
  await pause(page, 500);
}

async function fillBatchInputModal(page, products) {
  console.log('[Homelegance step3] click Batch Input…');
  const clicked = await clickVisibleButton(page, ['Batch Input'], { timeoutMs: 25000 });
  if (!clicked) return { ok: false, error: 'Batch Input button not found' };

  await pause(page, 600);
  const opened = await waitForDialogOpen(page, { timeoutMs: 20000 });
  if (!opened) {
    return { ok: false, error: 'Batch Input popup did not open (slow load?)' };
  }
  await pause(page, 300);

  // Prefer visible dialog textarea
  const textareaCandidates = [
    '.ui-dialog:visible textarea',
    '.modal.show textarea',
    '[role="dialog"]:visible textarea',
    'textarea:visible',
    '#batch_input',
    'textarea[name*="batch"]',
    'textarea[id*="batch"]',
  ];

  let area = null;
  for (const sel of textareaCandidates) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
      area = loc;
      break;
    }
  }

  if (!area) {
    return { ok: false, error: 'Batch Input dialog textarea not found' };
  }

  const payload = batchText(products);
  console.log('[Homelegance step3] paste batch lines:\n' + payload);
  await area.click({ timeout: 5000 });
  await area.fill('');
  await area.fill(payload);
  await pause(page, 300);

  // Must confirm the popup (stock Yes dialogs may open after — that is OK)
  let confirm = await confirmAndCloseBatchDialog(page);
  if (!confirm) {
    // Enter often submits the batch textarea form
    console.log('[Homelegance step3] Batch popup — try Enter / Ctrl+Enter');
    await area.focus().catch(() => {});
    await page.keyboard.press('Control+Enter').catch(() => {});
    await pause(page, 500);
    await page.keyboard.press('Enter').catch(() => {});
    await pause(page, 500);
    confirm = await confirmAndCloseBatchDialog(page);
  }
  if (!confirm) {
    console.warn('[Homelegance step3] Batch popup OK missing — buttons:', await listDialogButtons(page));
    return {
      ok: false,
      error: 'Batch Input popup OK/Submit not clicked — popup may still be open',
      payload,
      buttons: await listDialogButtons(page),
    };
  }

  await pause(page, 800);
  await handleStockDialogs(page, { timeoutMs: 12000 });
  await pause(page, 400);

  // Batch textarea should be gone; if Batch title still up, try OK once more
  const batchTa = page.locator('.ui-dialog:visible textarea, .modal.show textarea').first();
  if ((await batchTa.count()) > 0 && (await batchTa.isVisible().catch(() => false))) {
    console.warn('[Homelegance step3] batch textarea still visible — confirm again');
    await confirmAndCloseBatchDialog(page);
    await pause(page, 500);
    await handleStockDialogs(page, { timeoutMs: 8000 });
  }

  const popupClosed = await waitForDialogClosed(page, { timeoutMs: 10000 });
  return { ok: true, confirm, payload, popupClosed };
}

/** Fallback: type into Create Orders Model/Qty grid (observed working). */
async function fillModelQtyGrid(page, products) {
  const results = [];

  for (const p of products) {
    const model = String(p.subSku || '').trim();
    const qty = Math.max(1, Number(p.qtyRequested) || 1);
    if (!model) continue;

    // Empty model input in the table (last empty or first blank)
    const filled = await page.evaluate(
      ({ model, qty }) => {
        const headers = [...document.querySelectorAll('th, thead td')].map((h) =>
          (h.innerText || '').trim().toLowerCase()
        );
        let modelCol = headers.findIndex((h) => h === 'model' || h.includes('model'));
        let qtyCol = headers.findIndex((h) => h === 'qty' || h.includes('qty'));
        if (modelCol < 0) modelCol = 2;
        if (qtyCol < 0) qtyCol = 3;

        const rows = [...document.querySelectorAll('table tbody tr, .order-table tr, tr')];
        for (const row of rows) {
          const inputs = [...row.querySelectorAll('input:not([type="checkbox"]):not([type="hidden"])')];
          if (!inputs.length) continue;
          // Heuristic: row with a short empty text input = model cell
          const modelInput =
            inputs.find((i) => {
              const ph = (i.placeholder || '').toLowerCase();
              const name = (i.name || i.id || '').toLowerCase();
              return (
                (!i.value || !String(i.value).trim()) &&
                (ph.includes('model') || name.includes('model') || i.type === 'text')
              );
            }) || inputs[0];

          if (!modelInput) continue;
          if (String(modelInput.value || '').trim()) continue;

          modelInput.focus();
          modelInput.value = model;
          modelInput.dispatchEvent(new Event('input', { bubbles: true }));
          modelInput.dispatchEvent(new Event('change', { bubbles: true }));
          modelInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
          modelInput.blur();

          // Qty: next numeric input in row
          const qtyInput =
            inputs.find((i) => i !== modelInput && (i.type === 'number' || /qty|quantity/i.test(i.name || i.id || ''))) ||
            inputs[1];
          if (qtyInput) {
            qtyInput.focus();
            qtyInput.value = String(qty);
            qtyInput.dispatchEvent(new Event('input', { bubbles: true }));
            qtyInput.dispatchEvent(new Event('change', { bubbles: true }));
            qtyInput.blur();
          }
          return true;
        }
        return false;
      },
      { model, qty }
    );

    if (!filled) {
      // Playwright locator fallback: first empty textbox near "Model"
      const modelBox = page.locator('table input[type="text"], table input:not([type])').filter({ hasNotText: /.+/ }).first();
      try {
        // Find empty inputs
        const all = page.locator('table tbody tr input[type="text"], table tbody tr input:not([type="checkbox"]):not([type="hidden"])');
        const count = await all.count();
        let typed = false;
        for (let i = 0; i < count; i++) {
          const el = all.nth(i);
          const val = await el.inputValue().catch(() => 'x');
          if (val && String(val).trim()) continue;
          await el.click({ timeout: 2000 });
          await el.fill(model);
          await el.press('Tab');
          await page.waitForTimeout(400);
          // qty field likely focused next — or find number input in same row
          const row = el.locator('xpath=ancestor::tr[1]');
          const qtyInput = row.locator('input').nth(1);
          if ((await qtyInput.count()) > 0) {
            await qtyInput.fill(String(qty));
            await qtyInput.press('Tab');
          }
          typed = true;
          break;
        }
        results.push({
          subSku: model,
          qtyRequested: qty,
          status: typed ? 'pending' : 'failed',
          error: typed ? null : 'No empty Model row',
        });
        await pause(page, 400);
        await handleStockDialogs(page, { timeoutMs: 5000 });
        continue;
      } catch (err) {
        results.push({
          subSku: model,
          qtyRequested: qty,
          status: 'failed',
          error: err.message || 'grid fill failed',
        });
        continue;
      }
    }

    results.push({
      subSku: model,
      qtyRequested: qty,
      status: 'pending',
      error: null,
    });
    await pause(page, 300);
    await handleStockDialogs(page, { timeoutMs: 5000 });
  }

  return results;
}

async function scrapeGridLines(page) {
  return page
    .evaluate(() => {
      const out = [];
      const seen = new Set();

      const parseMoney = (text) => {
        const prices = [...String(text || '').matchAll(/([\d,]+\.\d{2})/g)].map((m) =>
          parseFloat(m[1].replace(/,/g, ''))
        );
        return prices.length ? prices[prices.length - 1] : null;
      };

      const moneyLabeled = (text, label) => {
        const re = new RegExp(
          String(label).replace(/\s+/g, '\\s*') + '[:\\s]*\\$?\\s*([\\d,]+\\.\\d{2})',
          'i'
        );
        const m = String(text || '').match(re);
        return m ? parseFloat(m[1].replace(/,/g, '')) : null;
      };

      /**
       * Read $.xx from a table cell.
       * Skips display:none / visibility:hidden. Strikethrough (Original) still counts.
       */
      const visibleCellPrice = (td) => {
        if (!td) return null;
        for (const s of td.querySelectorAll('span')) {
          const st = window.getComputedStyle(s);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const p = parseMoney(s.textContent);
          if (p != null) return p;
        }
        const raw = String(td.innerText || '').trim();
        if (!raw) return null;
        return parseMoney(raw);
      };

      const pushLine = (
        model,
        qtyRaw,
        unitPrice,
        totalPrice,
        description,
        outOfStock,
        extra = {}
      ) => {
        const subSku = String(model || '').trim();
        if (!subSku || /^(model|#)?$/i.test(subSku)) return;
        const qty = parseInt(String(qtyRaw ?? '0').replace(/[^\d]/g, ''), 10) || 0;
        if (!qty) return;
        const key = `${subSku.toLowerCase()}@${qty}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
          subSku,
          qtyAdded: qty,
          // Charged unit = Promotional if shown, else Original — never SubTotal×qty
          unitPrice: unitPrice != null ? unitPrice : null,
          promotionalPrice: extra.promotionalPrice != null ? extra.promotionalPrice : null,
          originalPrice: extra.originalPrice != null ? extra.originalPrice : null,
          // Line total = Homelegance SubTotal column (exact)
          totalPrice: totalPrice != null ? totalPrice : null,
          description: description || null,
          outOfStock: Boolean(outOfStock),
        });
      };

      const headerRow =
        document.querySelector(
          '.el-table__header-wrapper tr.db-common-table-header, .el-table__header-wrapper tr, table thead tr'
        ) || null;
      const headers = headerRow
        ? [...headerRow.querySelectorAll('th, td')].map((c) =>
            String(c.innerText || c.textContent || '')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase()
          )
        : [];

      const colIndex = (...names) => {
        for (const name of names) {
          const i = headers.findIndex((h) => h.includes(name));
          if (i >= 0) return i;
        }
        return -1;
      };

      // Headers: … Promotional Price($) | Original Price($) | … | SubTotal($)
      const idxPromo = colIndex('promotional price', 'promotional', 'promo');
      const idxOriginal = colIndex('original price', 'original');
      const idxSubtotal = colIndex('subtotal', 'sub total');
      const idxDesc = colIndex('description');

      // Main body only — fixed-column clones duplicate rows and confuse price scraping
      let rows = [
        ...document.querySelectorAll(
          '.unsubmitted-table .el-table__body-wrapper:not(.el-table__fixed-body-wrapper) tr.el-table__row, .el-table__body-wrapper:not(.el-table__fixed-body-wrapper) .el-table__body tr'
        ),
      ];
      if (!rows.length) {
        rows = [...document.querySelectorAll('table tbody tr, .el-table__body tr')].filter(
          (tr) => !tr.closest('.el-table__fixed')
        );
      }

      for (const row of rows) {
        if (row.closest('.el-table__fixed')) continue;
        const tds = [...row.querySelectorAll(':scope > td')];
        if (!tds.length) continue;
        const inputs = [...row.querySelectorAll('input')].filter(
          (i) => i.type !== 'checkbox' && i.type !== 'hidden' && i.type !== 'radio'
        );
        const model =
          (inputs[0] && String(inputs[0].value || '').trim()) ||
          (tds[2]?.querySelector('input')
            ? String(tds[2].querySelector('input').value || '').trim()
            : '') ||
          '';
        const qtyRaw =
          (inputs[1] && inputs[1].value) ||
          (tds[3]?.querySelector('input') && tds[3].querySelector('input').value) ||
          inputs.find((i, idx) => idx > 0)?.value ||
          '';

        // Exact column scrapes — Promotional wins over Original when present
        let promotionalPrice = idxPromo >= 0 ? visibleCellPrice(tds[idxPromo]) : null;
        let originalPrice = idxOriginal >= 0 ? visibleCellPrice(tds[idxOriginal]) : null;
        let scrapedSubtotal = idxSubtotal >= 0 ? visibleCellPrice(tds[idxSubtotal]) : null;

        // Always collect $.xx cells so we can fill promo/original even if headers misalign
        const cellPrices = tds
          .map((td) => visibleCellPrice(td))
          .filter((p) => p != null);
        if (scrapedSubtotal == null && cellPrices.length) {
          scrapedSubtotal = cellPrices[cellPrices.length - 1];
        }
        // Money cells before last (SubTotal): [promo?, original] — do NOT drop promo when it equals SubTotal
        const beforeSub = cellPrices.length >= 1 ? cellPrices.slice(0, -1) : [];
        // If column scrape missed promo/original, infer from those cells
        if (promotionalPrice == null && originalPrice == null && beforeSub.length >= 2) {
          const a = beforeSub[beforeSub.length - 2];
          const b = beforeSub[beforeSub.length - 1];
          promotionalPrice = Math.min(a, b);
          originalPrice = Math.max(a, b);
          // Same value twice → not a real promo
          if (Math.abs(promotionalPrice - originalPrice) < 0.001) promotionalPrice = null;
        } else if (originalPrice == null && beforeSub.length === 1) {
          originalPrice = beforeSub[0];
        } else if (originalPrice == null && beforeSub.length >= 2) {
          const pair = beforeSub.slice(-2);
          originalPrice = Math.max(...pair);
          if (promotionalPrice == null) {
            const lo = Math.min(...pair);
            if (Math.abs(lo - originalPrice) > 0.001) promotionalPrice = lo;
          }
        } else if (promotionalPrice == null && originalPrice != null && beforeSub.length >= 2) {
          const lo = Math.min(...beforeSub.slice(-2));
          if (Math.abs(lo - originalPrice) > 0.001) promotionalPrice = lo;
        }

        // Charged unit = promo if shown, else original (never SubTotal×qty)
        let unitPrice = promotionalPrice != null ? promotionalPrice : originalPrice;
        if (unitPrice == null && beforeSub.length) {
          unitPrice = beforeSub[beforeSub.length - 1];
        }

        const description =
          (idxDesc >= 0 ? String(tds[idxDesc]?.innerText || '').trim() : '') ||
          String(tds[4]?.innerText || '').trim() ||
          null;
        const rowText = String(row.innerText || '');
        const outOfStock = /out\s*of\s*stock/i.test(rowText);

        pushLine(model, qtyRaw, unitPrice, scrapedSubtotal, description, outOfStock, {
          promotionalPrice,
          originalPrice,
        });
      }

      // Fallback: any Model-looking input with a following Qty input
      const allInputs = [...document.querySelectorAll('input')].filter(
        (i) =>
          i.type !== 'checkbox' &&
          i.type !== 'hidden' &&
          i.type !== 'radio' &&
          i.offsetParent !== null &&
          !i.closest('.el-table__fixed')
      );
      for (let i = 0; i < allInputs.length; i++) {
        const val = String(allInputs[i].value || '').trim();
        // item codes look like 1645WH-4 / ABC-12HE
        if (!/^[A-Z0-9][A-Z0-9._-]{2,}$/i.test(val)) continue;
        if (/^(qty|quantity|model)$/i.test(val)) continue;
        const next = allInputs[i + 1];
        const qtyRaw = next ? next.value : '';
        const row = allInputs[i].closest('tr, .el-table__row');
        const outOfStock = /out\s*of\s*stock/i.test(String(row?.innerText || ''));
        pushLine(val, qtyRaw, null, null, null, outOfStock);
      }

      // Order-level totals Homelegance shows above the grid (exact labels — no calc)
      const summaryEl =
        document.querySelector('.db-table-total') ||
        document.querySelector('.order-head .db-table-total') ||
        document.querySelector('.surcharge-fee-span')?.parentElement;
      const summaryText =
        summaryEl?.innerText ||
        document.querySelector('.order-head')?.innerText ||
        document.body?.innerText ||
        '';
      const surchargeFee =
        parseMoney(document.querySelector('.surcharge-fee-span')?.innerText || '') ??
        moneyLabeled(summaryText, 'Surcharge Fee');
      const summary = {
        surchargeFee,
        totalPrice: moneyLabeled(summaryText, 'Total Price'),
        totalSavings: moneyLabeled(summaryText, 'Total Savings'),
        totalCuFt: moneyLabeled(summaryText, 'Total CuFt'),
        totalWeight: moneyLabeled(summaryText, 'Total Weight'),
      };

      return { lines: out, summary };
    })
    .catch(() => ({ lines: [], summary: null }));
}

/** Debug when Model/Qty grid stays empty after Batch OK. */
async function dumpGridDebug(page) {
  return page
    .evaluate(() => {
      const inputs = [...document.querySelectorAll('input')]
        .filter((i) => i.type !== 'hidden' && i.offsetParent !== null)
        .slice(0, 40)
        .map((i) => ({
          type: i.type,
          name: i.name || '',
          val: String(i.value || '').slice(0, 40),
          ph: i.placeholder || '',
        }));
      const rows = document.querySelectorAll(
        'table tbody tr, .el-table__body tr, .el-table__row'
      ).length;
      const bodyText = (document.body?.innerText || '').slice(0, 500);
      return { rows, inputs, bodyHint: bodyText.replace(/\s+/g, ' ').slice(0, 300) };
    })
    .catch((e) => ({ error: e.message }));
}

async function saveOrderDraft(page) {
  await pause(page, 400);
  const saved = await clickVisibleButton(page, ['Save Order'], { timeoutMs: 15000 });
  await pause(page, 600);
  await handleStockDialogs(page, { timeoutMs: 8000 });
  await pause(page, 400);
  return saved;
}

/** Parse Homelegance stock label → qty (0 if Out of stock / Low stock / empty). */
function parseWarehouseStockLabel(raw) {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return { raw: '', qty: 0, outOfStock: true };
  const lower = s.toLowerCase();
  if (/out\s*of\s*stock/.test(lower)) return { raw: s, qty: 0, outOfStock: true };
  if (/low\s*stock/.test(lower)) return { raw: s, qty: 0, outOfStock: false, lowStock: true };
  const m = s.replace(/,/g, '').match(/-?\d+/);
  const qty = m ? parseInt(m[0], 10) : 0;
  const n = Number.isFinite(qty) ? qty : 0;
  return { raw: s, qty: n, outOfStock: !(n > 0) };
}

/** Scrape Santa Fe Springs + Remote Warehouse Stock from product / PDP page. */
async function scrapeProductPageWarehouseStock(page) {
  const scraped = await page
    .evaluate(() => {
      const text = String(document.body?.innerText || '');
      const santa =
        text.match(/Santa\s*Fe\s*Springs\s*Warehouse\s*Stock\s*:?\s*([^\n\r]+)/i) ||
        text.match(/Warehouse\s*Stock\s*:?\s*([^\n\r]+)/i);
      const remote = text.match(/Remote\s*Warehouse\s*Stock\s*:?\s*([^\n\r]+)/i);
      return {
        santaFeRaw: santa ? santa[1].trim() : null,
        remoteRaw: remote ? remote[1].trim() : null,
        hint: text.replace(/\s+/g, ' ').trim().slice(0, 240),
      };
    })
    .catch(() => ({ santaFeRaw: null, remoteRaw: null, hint: '' }));

  const santaFe = parseWarehouseStockLabel(scraped.santaFeRaw);
  const remote = parseWarehouseStockLabel(scraped.remoteRaw);
  const available = santaFe.qty > 0 || remote.qty > 0 || Boolean(remote.lowStock);
  return {
    santaFe: santaFe.raw || scraped.santaFeRaw || null,
    remote: remote.raw || scraped.remoteRaw || null,
    santaFeQty: santaFe.qty,
    remoteQty: remote.qty,
    available,
    hint: scraped.hint || null,
  };
}

/**
 * Open product by MainSkuInventory subUrl, else site header search by model SKU.
 * Returns { ok, method, url }.
 */
async function openProductBySku(page, { sku, subUrl }) {
  const model = String(sku || '').trim();
  const direct = absUrl(subUrl);
  if (direct) {
    console.log(`[Homelegance step3] OOS check → goto subUrl ${direct}`);
    await page.goto(direct, { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
    await dismissOverlays(page);
    await pause(page, 500);
    return { ok: true, method: 'subUrl', url: direct };
  }

  if (!model) return { ok: false, method: 'none', url: null, error: 'No sku/subUrl' };

  const origin = getSiteOrigin();
  console.log(`[Homelegance step3] OOS check → site search for ${model}`);
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: getPageLoadMs() });
  await dismissOverlays(page);
  await pause(page, 400);

  const searchSelectors = [
    'input[name="keywords"]',
    'input#keywords',
    'input[name="keyword"]',
    'input[placeholder*="Search" i]',
    'input[type="search"]',
    'header input[type="text"]',
    '.search input[type="text"]',
  ];

  let filled = false;
  for (const sel of searchSelectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) === 0) continue;
    if (!(await loc.isVisible().catch(() => false))) continue;
    try {
      await loc.click({ timeout: 3000 });
      await loc.fill('');
      await loc.fill(model);
      filled = true;
      break;
    } catch {
      /* next */
    }
  }
  if (!filled) {
    return { ok: false, method: 'search', url: null, error: 'Search input not found' };
  }

  await page.keyboard.press('Enter').catch(() => {});
  await pause(page, 800);

  // Prefer a result link that contains the model code
  const clicked = await page.evaluate((skuNeedle) => {
    const needle = String(skuNeedle || '').toLowerCase();
    const links = [...document.querySelectorAll('a[href]')];
    const hit =
      links.find((a) => {
        const href = (a.getAttribute('href') || '').toLowerCase();
        const t = (a.innerText || a.textContent || '').toLowerCase();
        return href.includes(needle) || t.includes(needle);
      }) ||
      links.find((a) => /model|product|dining|chair|table/i.test(a.getAttribute('href') || ''));
    if (!hit) return null;
    hit.click();
    return hit.href || hit.getAttribute('href');
  }, model);

  await pause(page, 1000);
  await dismissOverlays(page);
  return {
    ok: true,
    method: 'search',
    url: clicked || page.url(),
  };
}

/**
 * Create Orders row shows Out of stock → verify Santa Fe / Remote on product page.
 * available=true → proceed (remote/back-order OK); else mark out_of_stock.
 */
async function verifyOutOfStockViaProductSearch(page, product) {
  const sku = String(product?.subSku || product?.mainSku || '').trim();
  const opened = await openProductBySku(page, { sku, subUrl: product?.subUrl });
  if (!opened.ok) {
    return {
      available: false,
      error: opened.error || 'Could not open product for stock check',
      method: opened.method,
      url: opened.url,
    };
  }
  await pause(page, 400);
  const stock = await scrapeProductPageWarehouseStock(page);
  console.log(
    `[Homelegance step3] OOS verify ${sku}: SantaFe=${stock.santaFe || '?'} Remote=${stock.remote || '?'} available=${stock.available}`
  );
  return {
    ...stock,
    method: opened.method,
    url: opened.url || page.url(),
    error: stock.available
      ? null
      : `Out of stock on all warehouses (Santa Fe: ${stock.santaFe || 'n/a'}, Remote: ${stock.remote || 'n/a'})`,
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
    mode: 'batch',
    cartItems,
    cartSummary: null,
    error: null,
  };

  const toAdd = products.filter((p) => p.subSku && (p.status === 'found' || p.status === 'pending'));

  if (dryRun) {
    for (const p of products) {
      cartItems.push({
        subSku: p.subSku,
        qtyRequested: p.qtyRequested,
        qtyAdded: 0,
        mainSku: p.mainSku,
        subUrl: p.subUrl,
        status: p.status === 'not_found' ? 'not_found' : 'planned',
        error: p.error || null,
        message: `Dry run — Batch Input ${p.subSku} x ${p.qtyRequested}`,
      });
    }
    result.success = toAdd.length > 0;
    if (!result.success) result.error = 'Dry run — nothing to add';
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

  if (!toAdd.length) {
    result.error = 'No products to add';
    return result;
  }

  try {
    await openCreateOrders(page);

    const batch = await fillBatchInputModal(page, toAdd);
    console.log('[Homelegance step3] batch input', {
      ok: batch.ok,
      confirm: batch.confirm,
      popupClosed: batch.popupClosed,
      error: batch.error,
    });

    if (!batch.ok) {
      console.warn('[Homelegance step3] Batch Input failed — falling back to Model/Qty grid');
      await fillModelQtyGrid(page, toAdd);
    } else {
      // Models from Batch Input; set Qty on each row (item code was paste-only)
      await pause(page, 600);
      await applyQtyOnGrid(page, toAdd);
    }

    // Wait for grid Model + Qty + Homelegance auto SubTotal/Surcharge to settle
    await pause(page, 600);
    let scraped = await scrapeGridLines(page);
    let grid = scraped.lines || [];
    let cartSummary = scraped.summary || null;
    for (
      let attempt = 0;
      attempt < 5 && (grid.length === 0 || grid.some((g) => g.totalPrice == null));
      attempt++
    ) {
      console.log(
        `[Homelegance step3] waiting for SubTotal/Surcharge (${attempt + 1}/5) lines=${grid.length}…`
      );
      await pause(page, 800);
      await handleStockDialogs(page, { timeoutMs: 5000 });
      if (batch.ok && grid.length === 0) await applyQtyOnGrid(page, toAdd);
      scraped = await scrapeGridLines(page);
      grid = scraped.lines || [];
      cartSummary = scraped.summary || cartSummary;
    }
    result.cartSummary = cartSummary;
    console.log(
      `[Homelegance step3] grid lines=${grid.length} → ${grid
        .map((g) => `${g.subSku}@${g.qtyAdded}=$${g.totalPrice ?? '?'}`)
        .join(', ')} surcharge=${cartSummary?.surchargeFee ?? '?'}`
    );
    if (grid.length === 0) {
      console.warn('[Homelegance step3] grid debug', JSON.stringify(await dumpGridDebug(page)));
    }

    for (const p of toAdd) {
      const hit = grid.find(
        (g) => String(g.subSku).toLowerCase() === String(p.subSku).toLowerCase()
      );
      if (hit) {
        cartItems.push({
          subSku: p.subSku,
          mainSku: p.mainSku,
          subUrl: p.subUrl || null,
          qtyRequested: p.qtyRequested,
          qtyAdded: hit.qtyAdded,
          unitPrice: hit.unitPrice,
          promotionalPrice: hit.promotionalPrice ?? null,
          originalPrice: hit.originalPrice ?? null,
          totalPrice: hit.totalPrice,
          surchargeFee: cartSummary?.surchargeFee ?? null,
          totalCuFt: cartSummary?.totalCuFt ?? null,
          totalWeight: cartSummary?.totalWeight ?? null,
          currency: 'USD',
          status: hit.qtyAdded >= p.qtyRequested ? 'added' : 'partial',
          error:
            hit.qtyAdded >= p.qtyRequested
              ? null
              : `grid qty ${hit.qtyAdded} < requested ${p.qtyRequested}`,
          method: batch.ok ? 'batch_input' : 'grid',
          gridOutOfStock: Boolean(hit.outOfStock),
        });
      } else {
        cartItems.push({
          subSku: p.subSku,
          mainSku: p.mainSku,
          subUrl: p.subUrl || null,
          qtyRequested: p.qtyRequested,
          qtyAdded: 0,
          unitPrice: null,
          totalPrice: null,
          surchargeFee: null,
          totalCuFt: null,
          totalWeight: null,
          currency: 'USD',
          status: 'failed',
          error: batch.ok
            ? 'Not found on Create Orders grid after Batch Input'
            : 'Not found on Create Orders grid after Model/Qty fill',
          method: batch.ok ? 'batch_input' : 'grid',
          gridOutOfStock: false,
        });
      }
    }

    // Create Orders "Out of stock" under date → verify Santa Fe / Remote via product page
    const oosRows = cartItems.filter((i) => i.gridOutOfStock && i.qtyAdded > 0);
    if (oosRows.length) {
      console.log(
        `[Homelegance step3] grid Out of stock → verify warehouses for ${oosRows
          .map((i) => i.subSku)
          .join(', ')}`
      );
      for (const item of oosRows) {
        const stock = await verifyOutOfStockViaProductSearch(page, item);
        item.warehouseStock = {
          santaFe: stock.santaFe,
          remote: stock.remote,
          santaFeQty: stock.santaFeQty,
          remoteQty: stock.remoteQty,
          available: stock.available,
          method: stock.method,
          url: stock.url,
        };
        if (stock.available) {
          item.stockNote = `Create Orders showed Out of stock; verified available (Santa Fe: ${stock.santaFe || 'n/a'}, Remote: ${stock.remote || 'n/a'})`;
          // proceed — keep added/partial
        } else {
          item.status = 'out_of_stock';
          item.error = stock.error || 'Out of stock on Santa Fe and Remote warehouses';
        }
      }
      // Return to Create Orders before Save
      await openCreateOrders(page);
      await pause(page, 500);
    }

    const saved = await saveOrderDraft(page);
    console.log(`[Homelegance step3] Save Order → ${saved || 'missing'}`);
  } catch (err) {
    result.error = err.message || String(err);
    console.error('[Homelegance step3] failed', err);
    if (!cartItems.length) {
      for (const p of toAdd) {
        cartItems.push({
          ...p,
          qtyAdded: 0,
          status: 'failed',
          error: result.error,
        });
      }
    }
  }

  const allOk = cartItems.length > 0 && cartItems.every((i) => i.status === 'added');
  const anyOk = cartItems.some((i) => i.status === 'added' || i.status === 'partial');
  result.success = allOk;
  if (!allOk) {
    result.error =
      result.error ||
      (anyOk
        ? 'Partial add via Batch Input / grid'
        : cartItems.map((i) => `${i.subSku}: ${i.error || i.status}`).join('; ') ||
          'Add failed');
  }
  return result;
}
