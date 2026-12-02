/**
 * Step 4 — Place Homelegance order after cart (observed Shop LA flow):
 *
 *   Unsubmitted Orders → Edit (newest) → Proceed to Checkout
 *   → Shopping Cart → Continue
 *   → Confirm Shipping Information (PO#, WILL CALL/DELIVERY, date, Ship To)
 *   → Confirm Order → Confirm Order
 *   → Surcharge Fee OK (if shown)
 *   → Open Orders: search Purchase Order # (= our PO#) → Download column PDF (salesOrder2) → S3
 *
 * URLs seen:
 *   /nmember/tablePageInit.htm?...          Unsubmitted / Open Orders
 *   /nmember/shopOrderManage.htm?...        Create / edit draft
 *   /nmember/confirmOrderInfo.htm?...       Shipping + confirm
 *   erpla.homelegance.com/j/s/salesOrder2…  Sales order PDF from Download column
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPageLoadMs, getSiteOrigin } from '../../config/homelegance/settings.js';
import {
  closeBrowserSession,
  getBrowserSession,
  runStep1Login,
} from './step_1_login.service.js';
import { uploadOrderDoc } from '../../utils/homelegance/s3Storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF_DIR = path.resolve(__dirname, '../../../downloads/homelegance-pdfs');

/** Open Orders list — search by Purchase Order # to find our Sales Order */
export const OPEN_ORDERS_URL =
  'https://shopla.homelegance.com/nmember/tablePageInit.htm?websiteId=1&table_serial=c417b36b8fd04556a328c0efbb01306d';

function ensurePdfDir() {
  fs.mkdirSync(PDF_DIR, { recursive: true });
  return PDF_DIR;
}

export function getHomelegancePdfDir() {
  return ensurePdfDir();
}

/** Resolve a saved PDF under downloads/homelegance-pdfs (path-traversal safe). */
export function resolveHomelegancePdfFile(fileName) {
  if (!fileName || typeof fileName !== 'string') return null;
  const base = path.basename(fileName);
  if (!base || base !== fileName.replace(/^.*[\\/]/, '')) return null;
  if (!/\.pdf$/i.test(base)) return null;
  const full = path.resolve(ensurePdfDir(), base);
  if (!full.startsWith(ensurePdfDir())) return null;
  if (!fs.existsSync(full)) return null;
  return full;
}

function shippingTypePreference() {
  return 'WILL_CALL';
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** Marketplace short codes for PO#: Walmart→WM, Overstock→OS, Amazon→AZ, Giga→G */
function marketplacePoCode(marketplace) {
  const m = String(marketplace || '').trim().toLowerCase();
  if (/walmart|^wm$/i.test(m)) return 'WM';
  if (/overstock|over\s*stock|^os$/i.test(m)) return 'OS';
  if (/amazon|^az$/i.test(m)) return 'AZ';
  if (/giga|^g$/i.test(m)) return 'G';
  // unknown: first letter uppercase (legacy fallback)
  return (m.charAt(0) || 'G').toUpperCase();
}

/**
 * Marketplace codes for saved docs: Giga→G, Walmart→WM, Overstock→OV, Amazon→AZ
 * e.g. G-CS697262442-SalesOrder.pdf / G-CS697262442-BOL.pdf / G-CS697262442-label.pdf
 */
export function marketplaceDocCode(marketplace) {
  const m = String(marketplace || '').trim().toLowerCase();
  if (/walmart|^wm$/i.test(m)) return 'WM';
  if (/overstock|over\s*stock|^ov$|^os$/i.test(m)) return 'OV';
  if (/amazon|^az$/i.test(m)) return 'AZ';
  if (/giga|^g$/i.test(m)) return 'G';
  return (m.charAt(0) || 'G').toUpperCase();
}

/** kind: SalesOrder | BOL | label | other-label */
export function buildOrderDocFileName({
  marketplace,
  orderId,
  kind,
  index = 0,
  ext = '.pdf',
} = {}) {
  const code = marketplaceDocCode(marketplace);
  const num = String(orderId || '')
    .trim()
    .replace(/[^\w-]/g, '');
  const safeNum = num || 'ORDER';
  const kindPart = String(kind || 'doc').trim() || 'doc';
  const suffix = index > 0 ? `-${index + 1}` : '';
  const extension = String(ext || '.pdf').startsWith('.')
    ? String(ext || '.pdf')
    : `.${ext}`;
  return `${code}-${safeNum}-${kindPart}${suffix}${extension}`;
}

/** PO# = month letter + marketplace code + "-" + order number → e.g. NG-1234455, NWM-1234455 */
export function buildPoNumber(orderJson, marketplace) {
  const orderNo = String(
    orderJson?.orderNo || orderJson?.order_no || orderJson?.orderLineInfo?.[0]?.poNo || ''
  ).trim();
  const market = String(
    marketplace ||
      orderJson?.marketplace ||
      orderJson?.marketPlace ||
      orderJson?.channel ||
      'Giga'
  ).trim();
  const monthLetter = MONTH_NAMES[new Date().getMonth()].charAt(0).toUpperCase();
  const marketCode = marketplacePoCode(market);
  const num = orderNo.replace(/[^\w-]/g, '') || 'WEBPO';
  return `${monthLetter}${marketCode}-${num}`.slice(0, 40);
}

/**
 * Prefer the PO we actually typed at checkout (stored on homeleganceOrder),
 * e.g. NG-CS697262442 — never rebuild a new month-prefix when searching Open Orders.
 */
export function resolvePurchaseOrder(orderJson, marketplace, explicit) {
  const fromExplicit = String(explicit || '').trim();
  if (fromExplicit) return fromExplicit;

  const oj = orderJson && typeof orderJson === 'object' ? orderJson : {};
  const hl = oj.homeleganceOrder || oj?.orderJson?.homeleganceOrder || {};
  const nested =
    (oj.addToCartOrder && oj.addToCartOrder.orderJson && oj.addToCartOrder.orderJson.homeleganceOrder) ||
    {};

  const candidates = [
    hl.purchaseOrder,
    hl.shipping?.po,
    nested.purchaseOrder,
    nested.shipping?.po,
    oj.purchaseOrder,
    oj.po,
  ];
  for (const c of candidates) {
    const v = String(c || '').trim();
    if (v) return v;
  }
  return buildPoNumber(oj, marketplace);
}

async function clickVisibleButton(page, texts, { timeoutMs = 12000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const names = Array.isArray(texts) ? texts : [texts];

  while (Date.now() < deadline) {
    for (const text of names) {
      const candidates = [
        `button:has-text("${text}")`,
        `a:has-text("${text}")`,
        `input[type="button"][value="${text}"]`,
        `input[type="submit"][value="${text}"]`,
        `.ui-dialog:visible button:has-text("${text}")`,
        `.el-dialog__wrapper:visible button:has-text("${text}")`,
        `.el-message-box__wrapper:visible button:has-text("${text}")`,
      ];
      for (const sel of candidates) {
        try {
          const loc = page.locator(sel).first();
          if ((await loc.count()) === 0) continue;
          if (!(await loc.isVisible().catch(() => false))) continue;
          const disabled = await loc.isDisabled().catch(() => false);
          if (disabled) continue;
          await loc.scrollIntoViewIfNeeded().catch(() => {});
          await loc.click({ timeout: 5000 });
          await page.waitForTimeout(600);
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

/**
 * When "Surcharge Fee" / "Surcharge Fee: $X.XX" dialog appears → click OK.
 * Safe no-op if dialog never shows.
 */
async function dismissSurchargeFeeDialog(page, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await page.evaluate(() => {
      const roots = [
        ...document.querySelectorAll(
          '.el-message-box__wrapper, .el-dialog__wrapper, .el-dialog, .ui-dialog, .modal.show, [role="dialog"]'
        ),
      ].filter((d) => {
        const s = window.getComputedStyle(d);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
      for (const d of roots) {
        const text = (d.innerText || '').replace(/\s+/g, ' ').trim();
        if (!/Surcharge\s*Fee/i.test(text)) continue;
        // Prefer OK inside this dialog
        const btn = [...d.querySelectorAll('button, .el-button, a, input[type="button"]')].find(
          (b) => /^OK$/i.test((b.textContent || b.value || '').trim())
        );
        if (btn) {
          btn.click();
          return { clicked: 'OK', fee: (text.match(/Surcharge\s*Fee[:\s]*\$?\s*([\d,]+\.?\d*)/i) || [])[1] || null };
        }
      }
      return null;
    });
    if (hit?.clicked) {
      await page.waitForTimeout(800);
      console.log('[Homelegance step4] Surcharge Fee dialog → OK', hit);
      return hit;
    }

    // Playwright fallback: message-box / dialog containing Surcharge Fee
    try {
      const box = page
        .locator('.el-message-box__wrapper, .el-dialog__wrapper, .ui-dialog')
        .filter({ hasText: /Surcharge\s*Fee/i })
        .first();
      if ((await box.count()) > 0 && (await box.isVisible().catch(() => false))) {
        const ok = box.locator('button:has-text("OK"), button:has-text("Ok")').first();
        if ((await ok.count()) > 0) {
          await ok.click({ timeout: 3000 });
          await page.waitForTimeout(800);
          console.log('[Homelegance step4] Surcharge Fee dialog → OK (locator)');
          return { clicked: 'OK', fee: null };
        }
      }
    } catch {
      /* keep polling */
    }
    await page.waitForTimeout(300);
  }
  return null;
}

async function waitForAnyText(page, patterns, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await page
      .locator('body')
      .innerText()
      .catch(() => '');
    for (const p of patterns) {
      if (p instanceof RegExp ? p.test(body) : body.includes(p)) return true;
    }
    await page.waitForTimeout(400);
  }
  return false;
}

/** Special Instructions stays blank on purpose. */
function buildSpecialInstructions() {
  return '';
}

async function goToUnsubmittedOrders(page) {
  const url = String(page.url() || '');
  if (/tablePageInit\.htm/i.test(url) || /unsubmitted/i.test(url)) {
    await waitForAnyText(page, ['Unsubmitted Orders', 'Edit'], 15000);
    return true;
  }

  const nav = page.locator('a:has-text("Unsubmitted Orders"), text=Unsubmitted Orders').first();
  if ((await nav.count()) > 0) {
    await nav.click({ timeout: 8000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
    await page.waitForTimeout(800);
    return true;
  }

  // Fallback: Create Orders page sometimes holds the draft after Go to Order
  if (/shopOrderManage\.htm/i.test(url)) return true;

  const origin = getSiteOrigin();
  await page.goto(`${origin}/nmember/shopOrderManage.htm?websiteId=1`, {
    waitUntil: 'domcontentloaded',
    timeout: getPageLoadMs(),
  });
  await page.waitForTimeout(800);
  return true;
}

async function openNewestUnsubmittedOrStayOnDraft(page) {
  const url = String(page.url() || '');

  // Already editing / creating an order with Proceed to Checkout
  const proceed = page.locator('button:has-text("Proceed to Checkout")');
  if ((await proceed.count()) > 0 && (await proceed.first().isVisible().catch(() => false))) {
    return { mode: 'draft_open' };
  }

  // Shopping cart wizard already open
  if (
    /confirmOrderInfo\.htm/i.test(url) ||
    (await page.locator('text=Confirm Shipping Information').count()) > 0 ||
    (await page.locator('text=Shopping Cart').count()) > 0
  ) {
    return { mode: 'wizard' };
  }

  await goToUnsubmittedOrders(page);

  const editBtn = page.locator('button:has-text("Edit"), a:has-text("Edit")').first();
  try {
    await editBtn.waitFor({ state: 'visible', timeout: 25000 });
    await editBtn.click({ timeout: 8000 });
    await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
    await page.waitForTimeout(1000);
    return { mode: 'edited_newest' };
  } catch {
    // Maybe Go to Order left us on Create Orders with lines already
    if ((await proceed.count()) > 0) return { mode: 'draft_open' };
    return { mode: 'no_draft', error: 'No Unsubmitted Order Edit button found' };
  }
}

async function fillLabeledInput(page, labelRe, value) {
  if (value == null || value === '') return false;
  return page.evaluate(
    ({ labelSource, val }) => {
      const re = new RegExp(labelSource, 'i');
      const nodes = [...document.querySelectorAll('label, td, th, div, span')];
      for (const n of nodes) {
        const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
        if (!re.test(t) || t.length > 40) continue;
        const scope = n.closest('tr, .form-group, .row, li, div') || n.parentElement;
        if (!scope) continue;
        const input = scope.querySelector('input:not([type="radio"]):not([type="checkbox"]), textarea');
        if (input) {
          input.focus();
          input.value = val;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
      }
      return false;
    },
    { labelSource: labelRe.source || String(labelRe), val: String(value) }
  );
}

async function selectShippingType(page, pref) {
  const wantWillCall = pref === 'WILL_CALL';
  const labels = wantWillCall
    ? ['WILL CALL', 'Will Call', 'Will call']
    : ['DELIVERY(Local)', 'DELIVERY', 'Delivery(Local)', 'Delivery'];

  for (const text of labels) {
    const radio = page.locator(`label:has-text("${text}") input[type="radio"], input[type="radio"]`).filter({
      has: page.locator(`xpath=ancestor::*[contains(., "${text}")]`),
    });
    // Simpler: click text then radio nearby
    const byText = page.getByText(text, { exact: false }).first();
    if ((await byText.count()) > 0 && (await byText.isVisible().catch(() => false))) {
      await byText.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
      return text;
    }
    void radio;
  }

  // JS fallback
  const ok = await page.evaluate((willCall) => {
    const radios = [...document.querySelectorAll('input[type="radio"]')];
    for (const r of radios) {
      const label =
        (r.closest('label')?.innerText || '') +
        (r.parentElement?.innerText || '') +
        (document.querySelector(`label[for="${r.id}"]`)?.innerText || '');
      const hit = willCall
        ? /will\s*call/i.test(label)
        : /delivery/i.test(label);
      if (hit) {
        r.click();
        return true;
      }
    }
    return false;
  }, wantWillCall);

  return ok ? (wantWillCall ? 'WILL CALL' : 'DELIVERY') : null;
}

/** Click Estimated Date label → open calendar → select first selectable day. */
async function pickFirstSelectableEstimatedDate(page) {
  // 1) Click the "Estimated Date" label (opens Element UI calendar)
  const opened = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('label, td, th, div, span')];
    for (const n of nodes) {
      const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
      if (!/Estimated\s*Date/i.test(t) || t.length > 40) continue;
      n.click();
      const scope = n.closest('tr, .el-form-item, .form-group, .row, div') || n.parentElement;
      const editor = scope?.querySelector('.el-date-editor') || document.querySelector('.el-date-editor');
      const icon = editor?.querySelector('.el-icon-date, .el-input__prefix');
      const input = editor?.querySelector('input.el-input__inner');
      // Also click icon/input so the panel always opens
      if (icon) icon.click();
      else if (input) {
        input.focus();
        input.click();
      }
      return 'label';
    }
    const editor = document.querySelector('.el-date-editor');
    const icon = editor?.querySelector('.el-icon-date, .el-input__prefix');
    const input = editor?.querySelector('input.el-input__inner');
    if (icon) {
      icon.click();
      return 'icon';
    }
    if (input) {
      input.click();
      return 'input';
    }
    return null;
  });
  await page.waitForTimeout(2000);

  // Wait for calendar panel to appear
  for (let i = 0; i < 8; i++) {
    const panelOpen = await page.evaluate(
      () =>
        !!document.querySelector(
          '.el-picker-panel:not([style*="display: none"]), .el-date-picker, .el-date-table'
        )
    );
    if (panelOpen) break;
    // re-click calendar icon
    await page.evaluate(() => {
      document.querySelector('.el-date-editor .el-icon-date')?.click();
      document.querySelector('.el-date-editor input')?.click();
    });
    await page.waitForTimeout(800);
  }

  // 2) Log selectable days, 3) click the first one
  const picked = await page.evaluate(() => {
    const cells = [...document.querySelectorAll('.el-date-table td')].filter((td) => {
      if (td.classList.contains('disabled')) return false;
      if (td.classList.contains('available')) return true;
      // some builds mark current-month days without .available
      if (
        !td.classList.contains('prev-month') &&
        !td.classList.contains('next-month') &&
        !td.classList.contains('disabled') &&
        (td.innerText || '').trim()
      ) {
        return true;
      }
      return false;
    });
    const selectable = cells.map((td) => (td.innerText || '').trim()).filter(Boolean);
    const first = cells[0];
    if (!first) return { day: null, selectable };
    const clickable = first.querySelector('div') || first;
    clickable.click();
    return { day: (first.innerText || '').trim() || 'picked', selectable };
  });
  await page.waitForTimeout(1500);

  // If panel still open / no value, try clicking first available again
  let value = await page.evaluate(
    () => document.querySelector('.el-date-editor input.el-input__inner')?.value || null
  );
  if (!value || !picked?.day) {
    await page.evaluate(() => {
      document.querySelector('.el-date-editor .el-icon-date')?.click();
    });
    await page.waitForTimeout(1000);
    await page.evaluate(() => {
      const first = document.querySelector('.el-date-table td.available:not(.disabled)');
      if (first) (first.querySelector('div') || first).click();
    });
    await page.waitForTimeout(1000);
    value = await page.evaluate(
      () => document.querySelector('.el-date-editor input.el-input__inner')?.value || null
    );
  }

  console.log('[Homelegance step4] Estimated Date', {
    opened,
    day: picked?.day,
    selectable: picked?.selectable,
    value,
  });

  return { opened, picked: picked?.day, selectable: picked?.selectable || [], value };
}

/** Click Ship To label → Consignee Information popup → Select → Close. */
async function selectShipToFromPopup(page) {
  // 1) Click Ship To label, then every input in that form-item (id + company name)
  const opened = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('label, td, th, div, span')];
    for (const n of nodes) {
      const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
      if (!/^Ship\s*To/i.test(t) || t.length > 20) continue;
      n.click();
      const scope = n.closest('.el-form-item, tr, .form-group, .row, div') || n.parentElement;
      const inputs = [...(scope?.querySelectorAll('input') || [])];
      // Prefer company-name input (non-numeric), then any readonly
      const company = inputs.find((i) => i.value && !/^\d+$/.test(i.value));
      const idInput = inputs.find((i) => /^\d+$/.test(i.value || ''));
      const target = company || idInput || inputs[0];
      if (target) {
        target.focus();
        target.click();
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return { how: 'label+input', value: target.value || null, inputCount: inputs.length };
      }
      // Also click content area of form-item
      scope?.querySelector('.el-form-item__content, .el-input')?.click();
      return { how: 'label', value: null, inputCount: 0 };
    }
    return null;
  });
  await page.waitForTimeout(2000);

  // Retry open until Consignee / Search Ship To dialog is visible
  for (let i = 0; i < 8; i++) {
    const popupOpen = await page.evaluate(() => {
      return [...document.querySelectorAll('.el-dialog__wrapper')].some((d) => {
        const s = window.getComputedStyle(d);
        if (s.display === 'none' || s.visibility === 'hidden') return false;
        return /Consignee|Search\s*Ship\s*To/i.test(d.innerText || '');
      });
    });
    if (popupOpen) break;

    // Playwright-native click on visible Ship To company input
    try {
      const shipInput = page
        .locator('.el-form-item')
        .filter({ hasText: /^Ship\s*To/i })
        .locator('input.el-input__inner')
        .last();
      await shipInput.click({ timeout: 3000 });
    } catch {
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll('label, td, th, div, span')];
        for (const n of nodes) {
          const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
          if (!/^Ship\s*To/i.test(t) || t.length > 20) continue;
          n.click();
          const scope = n.closest('.el-form-item, tr, .form-group, .row, div') || n.parentElement;
          const inputs = [...(scope?.querySelectorAll('input') || [])];
          for (const inp of inputs) inp.click();
          scope?.querySelector('.el-input')?.click();
          break;
        }
      });
    }
    await page.waitForTimeout(1000);
  }

  // 2) Click "Select" radio inside Consignee Information dialog
  const selected = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.el-dialog__wrapper')].filter((d) => {
      const s = window.getComputedStyle(d);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      return /Consignee|Search\s*Ship\s*To/i.test(d.innerText || '');
    });
    for (const d of dialogs) {
      const radios = [...d.querySelectorAll('input[type="radio"]:not(:disabled)')];
      for (const radio of radios) {
        const labelText = (
          radio.closest('label')?.innerText ||
          radio.parentElement?.innerText ||
          ''
        ).trim();
        if (!/Select/i.test(labelText) && radio.getAttribute('aria-label') !== 'Select') {
          // still allow unlabeled address radios that aren't WILL CALL
          if (/WILL\s*CALL|DELIVERY/i.test(labelText)) continue;
        }
        radio.click();
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
        const card = radio.closest('.el-card, .ship-to, li, div');
        return {
          type: 'select-radio',
          text: (card?.innerText || labelText || 'Select').replace(/\s+/g, ' ').trim().slice(0, 160),
        };
      }
      const selectLabel = [...d.querySelectorAll('label, span')].find((el) =>
        /^Select$/i.test((el.textContent || '').trim())
      );
      if (selectLabel) {
        selectLabel.click();
        return { type: 'select-label', text: 'Select' };
      }
    }
    return null;
  });
  await page.waitForTimeout(1000);

  // 3) Close only the Consignee / Ship To dialog footer Close button
  const closed = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.el-dialog__wrapper')].filter((d) => {
      const s = window.getComputedStyle(d);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      return /Consignee|Search\s*Ship\s*To/i.test(d.innerText || '');
    });
    for (const d of dialogs) {
      const btn = [...d.querySelectorAll('button, .el-button')].find((b) =>
        /^Close$/i.test((b.textContent || '').trim())
      );
      if (btn) {
        btn.click();
        return 'footer-close';
      }
      const x = d.querySelector('.el-dialog__headerbtn, .el-dialog__close');
      if (x) {
        x.click();
        return 'x';
      }
    }
    return null;
  });
  await page.waitForTimeout(1500);

  // Ensure dialog gone
  await page.evaluate(() => {
    [...document.querySelectorAll('.el-dialog__wrapper')].forEach((w) => {
      if (/Consignee|Search\s*Ship\s*To/i.test(w.innerText || '')) {
        if (getComputedStyle(w).display !== 'none') {
          const btn = [...w.querySelectorAll('button')].find((b) =>
            /^Close$/i.test((b.textContent || '').trim())
          );
          btn?.click();
        }
      }
    });
  });
  await page.waitForTimeout(800);

  const shipToValue = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('label, td, th, div, span')];
    for (const n of nodes) {
      const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
      if (!/^Ship\s*To/i.test(t) || t.length > 20) continue;
      const scope = n.closest('.el-form-item, tr, .form-group, .row, div') || n.parentElement;
      const inputs = [...(scope?.querySelectorAll('input') || [])];
      const company = inputs.find((i) => i.value && !/^\d+$/.test(i.value));
      return company?.value || inputs.map((i) => i.value).filter(Boolean).join('|') || null;
    }
    return null;
  });

  console.log('[Homelegance step4] Ship To', { opened, selected, closed, shipToValue });
  return { opened, selected, closed, shipToValue };
}

async function clearSpecialInstructions(page) {
  await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('label, td, th, div, span')];
    for (const n of nodes) {
      const t = (n.childNodes?.[0]?.textContent || n.textContent || '').trim();
      if (!/Special\s*Instructions/i.test(t) || t.length > 40) continue;
      const scope = n.closest('tr, .el-form-item, .form-group, .row, div') || n.parentElement;
      const ta = scope?.querySelector('textarea, input');
      if (ta) {
        ta.value = '';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    // also clear any lone textarea in the shipping form area
    for (const ta of document.querySelectorAll('textarea')) {
      if (!ta.offsetParent) continue;
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
}

async function fillShippingForm(page, orderJson, marketplace) {
  const po = buildPoNumber(orderJson, marketplace);
  await fillLabeledInput(page, /PO\s*#?/, po);
  await page.waitForTimeout(600);

  const shipType = await selectShippingType(page, shippingTypePreference());
  await page.waitForTimeout(800);

  const datePick = await pickFirstSelectableEstimatedDate(page);
  await page.waitForTimeout(800);

  const shipTo = await selectShipToFromPopup(page);
  await page.waitForTimeout(800);

  // Do not write anything in Special Instructions
  await clearSpecialInstructions(page);

  return {
    po,
    shipType,
    estimatedDate: datePick.value || datePick.picked,
    datePick,
    shipTo: shipTo.shipToValue || shipTo.selected?.text || null,
    shipToDetail: shipTo,
    specialInstructions: '',
  };
}

async function scrapeCheckoutSummary(page) {
  return page
    .evaluate(() => {
      const body = document.body?.innerText || '';
      const money = (re) => {
        const m = body.match(re);
        return m ? m[1] : null;
      };
      return {
        totalPrice: money(/Total\s*Price[:\s]*\$?\s*([\d,]+\.?\d*)/i),
        surchargeFee: money(/Surcharge\s*Fee[:\s]*\$?\s*([\d,]+\.?\d*)/i),
        url: location.href,
        snippet: body.replace(/\s+/g, ' ').trim().slice(0, 400),
      };
    })
    .catch(() => null);
}

/**
 * Upload PDF bytes straight to S3 (memory buffer only — no local disk).
 * Safe for server deploy. Attaches `_buffer` for HTTP response if needed.
 */
async function uploadPurchasePdfBuffer(
  buffer,
  {
    brand,
    orderId,
    safePo,
    salesOrder,
    stamp,
    source,
    purchaseOrder,
    salesOrder2Url,
    marketplace,
  }
) {
  // G-{orderNo}-SalesOrder.pdf (marketplace code + order id)
  const s3Name = buildOrderDocFileName({
    marketplace: marketplace || 'Giga',
    orderId: orderId || safePo || purchaseOrder,
    kind: 'SalesOrder',
    ext: '.pdf',
  });
  const doc = {
    type: 'pdf',
    source: source || 'open-orders-download-s3',
    fileName: s3Name,
    filePath: null,
    url: null,
    s3Key: null,
    relativePath: null,
    purchaseOrder: purchaseOrder || null,
    salesOrder: salesOrder || null,
    brand,
    orderId: orderId || null,
    salesOrder2Url: salesOrder2Url || null,
  };

  if (!buffer?.length) {
    throw new Error('Empty PDF buffer');
  }
  if (!orderId) {
    console.warn('[Homelegance] skip S3 upload — no orderId');
    doc._buffer = buffer;
    return doc;
  }

  const uploaded = await uploadOrderDoc({
    brand,
    orderId,
    docFolder: 'purchase_docs',
    fileName: s3Name,
    buffer,
    contentType: 'application/pdf',
  });
  if (!uploaded) {
    throw new Error('S3 upload failed (not configured?)');
  }
  doc.s3Key = uploaded.key;
  doc.relativePath = uploaded.relativePath;
  doc.url = uploaded.url;
  doc._buffer = buffer;
  console.log('[Homelegance] PDF buffer → S3 (no local file)', {
    po: purchaseOrder,
    salesOrder,
    source: doc.source,
    s3: doc.relativePath,
    bytes: buffer.length,
  });
  return doc;
}

/**
 * Find Open Orders row for PO# and extract Download-column salesOrder2 PDF href.
 * Correct PDF is the Download column link (not Record Detail → Save as PDF).
 */
async function findOpenOrdersDownloadPdf(page, poVal) {
  return page.evaluate((po) => {
    const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
    const want = norm(po);

    const pickUrl = (el) => {
      if (!el) return '';
      const direct =
        el.getAttribute('href') ||
        el.getAttribute('data-href') ||
        el.getAttribute('data-url') ||
        el.getAttribute('data-src') ||
        '';
      if (direct && direct !== '#' && !/^javascript:/i.test(direct)) return direct;
      const blob = [
        el.getAttribute('onclick') || '',
        el.getAttribute('ng-click') || '',
        el.outerHTML || '',
      ].join(' ');
      const m =
        blob.match(/https?:\/\/[^'"\s)]*salesOrder2[^'"\s)]*/i) ||
        blob.match(/['"]([^'"]*salesOrder2[^'"]*)['"]/i) ||
        blob.match(/['"]([^'"]*salesOrderFormat=[^'"]*)['"]/i);
      return m ? m[1] || m[0] : '';
    };

    const headerCells = [
      ...document.querySelectorAll(
        '.el-table__header-wrapper th, .el-table__header th, thead th'
      ),
    ];
    let downloadIdx = -1;
    headerCells.forEach((th, i) => {
      const t = (th.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^download$/i.test(t) || /\bdownload\b/i.test(t)) downloadIdx = i;
    });

    const rows = [...document.querySelectorAll('.el-table__body tr, tbody tr')];
    for (const tr of rows) {
      const text = norm(tr.innerText || '');
      if (!want || !text.includes(want)) continue;

      const cells = [...tr.querySelectorAll('td')];
      const downloadCell =
        downloadIdx >= 0 && downloadIdx < cells.length ? cells[downloadIdx] : null;
      const roots = downloadCell ? [downloadCell, tr] : [tr];

      let pdfHref = '';
      let pdfSelectorHint = '';

      for (const root of roots) {
        const nodes = [...root.querySelectorAll('a, button, i, img, span, div')];
        for (const el of nodes) {
          const href = pickUrl(el) || pickUrl(el.closest('a'));
          if (/salesOrder2/i.test(href) || /salesOrderFormat=/i.test(href)) {
            pdfHref = href;
            pdfSelectorHint = 'salesOrder2';
            break;
          }
          if (/\.pdf($|\?)/i.test(href) || /\/pdf\b/i.test(href)) {
            pdfHref = href;
            pdfSelectorHint = 'pdf-href';
            break;
          }
        }
        if (pdfHref) break;

        const candidates = nodes.filter((el) => {
          const blob = [
            el.getAttribute('title') || '',
            el.getAttribute('aria-label') || '',
            el.getAttribute('alt') || '',
            el.className || '',
            el.textContent || '',
            el.getAttribute('src') || '',
          ].join(' ');
          return /\bpdf\b/i.test(blob) || /icon-pdf|pdf-icon|file-pdf/i.test(blob);
        });
        for (const el of candidates) {
          const href = pickUrl(el) || pickUrl(el.closest('a'));
          if (href) {
            pdfHref = href;
            pdfSelectorHint = 'pdf-icon';
            break;
          }
          if (!pdfHref) {
            pdfHref = '__CLICK_PDF_ICON__';
            pdfSelectorHint = 'pdf-icon-noclickhref';
          }
        }
        if (pdfHref && pdfHref !== '__CLICK_PDF_ICON__') break;
        if (pdfHref) break;
      }

      const soLink = [...tr.querySelectorAll('a')].find((a) =>
        /^[A-Z]{2,}\d+/i.test((a.textContent || '').trim())
      );

      return {
        salesOrder: soLink ? (soLink.textContent || '').trim() : null,
        pdfHref: pdfHref || null,
        pdfSelectorHint,
        downloadIdx,
        cells: cells.map((td) => (td.innerText || '').trim().slice(0, 80)),
      };
    }
    return null;
  }, poVal);
}

/**
 * Click Download-column PDF for the PO row (salesOrder2).
 */
async function clickOpenOrdersDownloadPdf(page, poVal) {
  return page.evaluate((po) => {
    const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
    const want = norm(po);

    const headerCells = [
      ...document.querySelectorAll(
        '.el-table__header-wrapper th, .el-table__header th, thead th'
      ),
    ];
    let downloadIdx = -1;
    headerCells.forEach((th, i) => {
      const t = (th.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^download$/i.test(t) || /\bdownload\b/i.test(t)) downloadIdx = i;
    });

    const rows = [...document.querySelectorAll('.el-table__body tr, tbody tr')];
    for (const tr of rows) {
      if (!norm(tr.innerText || '').includes(want)) continue;
      const cells = [...tr.querySelectorAll('td')];
      const downloadCell =
        downloadIdx >= 0 && downloadIdx < cells.length ? cells[downloadIdx] : null;
      const roots = downloadCell ? [downloadCell, tr] : [tr];

      for (const root of roots) {
        const byHref = [...root.querySelectorAll('a[href], [href]')].find((a) => {
          const href = a.getAttribute('href') || '';
          return (
            /salesOrder2/i.test(href) ||
            /salesOrderFormat=/i.test(href) ||
            /\.pdf($|\?)/i.test(href)
          );
        });
        if (byHref) {
          byHref.removeAttribute('target');
          const href = byHref.getAttribute('href') || '';
          byHref.click();
          return { clicked: true, via: 'href', href };
        }

        const pdfEl = [...root.querySelectorAll('a, button, i, img, span')].find((el) => {
          const blob = [
            el.getAttribute('title') || '',
            el.getAttribute('aria-label') || '',
            el.className || '',
            el.textContent || '',
            el.getAttribute('src') || '',
          ].join(' ');
          return /\bpdf\b/i.test(blob) || /icon-pdf|pdf-icon|file-pdf/i.test(blob);
        });
        if (pdfEl) {
          const clickable = pdfEl.closest('a, button') || pdfEl;
          const oc = `${clickable.getAttribute('onclick') || ''} ${clickable.outerHTML || ''}`;
          const m =
            oc.match(/https?:\/\/[^'"\s)]*salesOrder2[^'"\s)]*/i) ||
            oc.match(/['"]([^'"]*salesOrder2[^'"]*)['"]/i);
          const hrefFromOnclick = m ? m[1] || m[0] : '';
          if (hrefFromOnclick && window.__hlCapturedPdfUrl == null) {
            window.__hlCapturedPdfUrl = hrefFromOnclick;
          }
          clickable.click();
          return { clicked: true, via: 'pdf-icon', href: hrefFromOnclick || '' };
        }
      }
    }
    return { clicked: false };
  }, poVal);
}

/**
 * After place / on-demand: Open Orders → search PO# → click Download-column PDF (salesOrder2) → S3.
 * That PO# is how we know which row is ours.
 * Then upload to S3: order_downloads/{brand}/{orderId}/purchase_docs/{file}.pdf
 *
 * @param {import('playwright').Page} page
 * @param {string} poNumber
 * @param {{ orderId?: string, brand?: string, marketplace?: string }} [opts]
 */
export async function downloadPdfViaOpenOrders(page, poNumber, opts = {}) {
  const po = String(poNumber || '').trim();
  if (!po) return { ok: false, error: 'No PO# to search', docs: [] };
  const brand = String(opts.brand || 'Homelegance').trim() || 'Homelegance';
  const marketplace = String(opts.marketplace || 'Giga').trim() || 'Giga';
  const orderId = String(
    opts.orderId ||
      opts.orderNo ||
      po.replace(/^[A-Z]+-/, '') ||
      ''
  ).trim();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safePo = po.replace(/[^\w.-]+/g, '_');

  await page.goto(OPEN_ORDERS_URL, {
    waitUntil: 'domcontentloaded',
    timeout: getPageLoadMs(),
  });
  await page.waitForTimeout(3000);

  // Fill Purchase Order # then click the form Search button (not header search)
  const poInput = page
    .locator('.el-form-item')
    .filter({ hasText: /Purchase\s*Order\s*#/i })
    .locator('input.el-input__inner, input')
    .first();
  try {
    await poInput.waitFor({ state: 'visible', timeout: 15000 });
    await poInput.click({ timeout: 5000 });
    await poInput.fill('');
    await poInput.type(po, { delay: 25 });
    const typed = await poInput.inputValue().catch(() => '');
    if (typed !== po) {
      await poInput.fill(po);
    }
  } catch {
    return { ok: false, error: 'Purchase Order # field not found', docs: [] };
  }

  await page.waitForTimeout(500);

  // Form Search sits with Export / Detailed Report / Reset — avoid header "Search Homelegance"
  async function clickFormSearch() {
    const candidates = [
      page.locator('button.el-button').filter({ hasText: /^Search$/i }),
      page.getByRole('button', { name: /^Search$/i }),
      page.locator('button:has-text("Search")').filter({ hasNotText: /Homelegance/i }),
    ];
    for (const loc of candidates) {
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < n; i++) {
        const btn = loc.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        const box = await btn.boundingBox().catch(() => null);
        // Prefer buttons in the filter area (not tiny header icons)
        if (box && box.y < 80) continue;
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ timeout: 5000 });
        console.log('[Homelegance] clicked form Search after typing PO#', po);
        return true;
      }
    }
    // Last resort: DOM — button whose text is exactly Search near Reset/Export
    return page.evaluate(() => {
      const btns = [...document.querySelectorAll('button, .el-button')].filter((b) => {
        const t = (b.textContent || '').replace(/\s+/g, ' ').trim();
        return /^Search$/i.test(t);
      });
      const preferred =
        btns.find((b) => {
          const parent = (b.closest('div')?.innerText || '').slice(0, 200);
          return /Export|Reset|Detailed\s*Report/i.test(parent);
        }) || btns[btns.length - 1];
      if (!preferred) return false;
      preferred.click();
      return true;
    });
  }

  let searched = await clickFormSearch();
  await page.waitForTimeout(2500);

  // Wait until the matching PO row appears in the Open Orders table
  let rowReady = false;
  for (let i = 0; i < 20; i++) {
    rowReady = await page.evaluate((poVal) => {
      const want = String(poVal || '').replace(/\s+/g, '').toUpperCase();
      return [...document.querySelectorAll('.el-table__body tr')].some((tr) =>
        String(tr.innerText || '')
          .replace(/\s+/g, '')
          .toUpperCase()
          .includes(want)
      );
    }, po);
    if (rowReady) break;
    await page.waitForTimeout(500);
  }

  if (!rowReady) {
    // Retry: retype PO → click Search again
    await poInput.click().catch(() => {});
    await poInput.fill('');
    await poInput.type(po, { delay: 30 });
    await page.waitForTimeout(400);
    searched = await clickFormSearch();
    await page.waitForTimeout(2500);
    for (let i = 0; i < 16; i++) {
      rowReady = await page.evaluate((poVal) => {
        const want = String(poVal || '').replace(/\s+/g, '').toUpperCase();
        return [...document.querySelectorAll('.el-table__body tr')].some((tr) =>
          String(tr.innerText || '')
            .replace(/\s+/g, '')
            .toUpperCase()
            .includes(want)
        );
      }, po);
      if (rowReady) break;
      await page.waitForTimeout(500);
    }
  }

  // Download column PDF (salesOrder2) — NOT Record Detail → Save as PDF
  const rowMeta = await findOpenOrdersDownloadPdf(page, po);
  if (!rowMeta) {
    return {
      ok: false,
      error: `No Open Orders row for Purchase Order # ${po}`,
      searched,
      rowReady,
      docs: [],
    };
  }

  const salesOrder = rowMeta.salesOrder || null;
  if (!rowMeta.pdfHref) {
    return {
      ok: false,
      error: `Download column PDF not found for Purchase Order # ${po}`,
      searched,
      rowReady,
      salesOrder,
      downloadIdx: rowMeta.downloadIdx,
      cells: rowMeta.cells,
      docs: [],
    };
  }

  const docs = [];
  const absPdfUrl = (() => {
    const href = rowMeta.pdfHref;
    if (!href || href === '__CLICK_PDF_ICON__') return null;
    if (/^https?:\/\//i.test(href)) return href;
    // Download column links usually point at erpla salesOrder2, not shopla origin
    if (/salesOrder2|salesOrderFormat=/i.test(href) || /^\/?j\/s\//i.test(href)) {
      try {
        return new URL(href, 'https://erpla.homelegance.com/').toString();
      } catch {
        /* fall through */
      }
    }
    try {
      return new URL(href, page.url()).toString();
    } catch {
      return href;
    }
  })();

  console.log('[Homelegance] Open Orders Download PDF', {
    po,
    salesOrder,
    hint: rowMeta.pdfSelectorHint,
    href: absPdfUrl || rowMeta.pdfHref,
  });

  /** Resolve relative salesOrder2 URLs against erpla */
  function resolvePdfUrl(href) {
    if (!href || href === '__CLICK_PDF_ICON__') return null;
    if (/^https?:\/\//i.test(href)) return href;
    if (/salesOrder2|salesOrderFormat=/i.test(href) || /^\/?j\/s\//i.test(href)) {
      try {
        return new URL(href, 'https://erpla.homelegance.com/').toString();
      } catch {
        /* fall through */
      }
    }
    try {
      return new URL(href, page.url()).toString();
    } catch {
      return href;
    }
  }

  /** Keep only real %PDF bytes. */
  function asPdfBuffer(buf) {
    if (!buf?.length) return null;
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (raw.slice(0, 5).toString('latin1').startsWith('%PDF')) return raw;
    const idx = raw.indexOf(Buffer.from('%PDF'));
    if (idx >= 0 && idx < 2048) return raw.slice(idx);
    return null;
  }

  /** Close every tab except Open Orders — never leave Chrome PDF viewer open. */
  async function closeExtraTabs() {
    for (const p of page.context().pages()) {
      if (p !== page) await p.close().catch(() => {});
    }
  }

  /** If Download opens HTML print report, try ERP salesOrder2 with same id. */
  function salesOrder2CandidatesFromUrl(url) {
    const out = [];
    try {
      const u = new URL(String(url).replace(/%0A/gi, '').replace(/\r?\n/g, ''));
      const id = (u.searchParams.get('id') || '').replace(/\r?\n/g, '').trim();
      if (!id) return out;
      const enc = encodeURIComponent(id);
      out.push(`https://erpla.homelegance.com/j/s/salesOrder2?id=${enc}`);
      out.push(`https://erpla.homelegance.com/j/s/salesOrder2?salesOrderFormat=pdf&id=${enc}`);
      out.push(`https://shopla.homelegance.com/j/s/salesOrder2?id=${enc}`);
    } catch {
      /* ignore */
    }
    return out;
  }

  /** Prefer original sales order print (no is_copy=… COPY watermark). */
  function stripCopyParam(url) {
    try {
      const u = new URL(String(url).replace(/%0A/gi, '').replace(/\r?\n/g, ''));
      u.searchParams.delete('is_copy');
      return u.toString();
    } catch {
      return String(url || '');
    }
  }

  /**
   * Download column opens printSalesOrderReport.htm (HTML), not a binary PDF.
   * Load that HTML in a temp tab → page.pdf of the form → close (buffer only).
   */
  async function renderPrintReportToPdf(url) {
    if (!url || !/printSalesOrderReport/i.test(url)) return null;
    const candidates = [];
    const noCopy = stripCopyParam(url);
    if (noCopy) candidates.push(noCopy);
    if (url && url !== noCopy) candidates.push(String(url).replace(/%0A/gi, '').replace(/\r?\n/g, ''));

    const tmp = await page.context().newPage();
    try {
      for (const target of candidates) {
        console.log('[Homelegance] render print report → PDF', {
          url: target.slice(0, 160),
        });
        await tmp.goto(target, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await tmp
          .waitForFunction(
            () => {
              const t = (document.body?.innerText || '').replace(/\s+/g, ' ');
              return /HOMELEGANCE|Sales\s*Order|PI\s*No|PO\s*No/i.test(t) && t.length > 200;
            },
            { timeout: 30000 }
          )
          .catch(() => {});
        await tmp.waitForTimeout(1500);

        // If page embeds a real PDF, GET those bytes instead of screenshotting the viewer
        const embedUrl = await tmp
          .evaluate(() => {
            const el = document.querySelector(
              'embed[type*="pdf"], embed[src*=".pdf"], iframe[src*=".pdf"], iframe[src*="salesOrder2"], object[data*=".pdf"]'
            );
            return (
              el?.getAttribute('src') ||
              el?.getAttribute('data') ||
              null
            );
          })
          .catch(() => null);
        if (embedUrl) {
          const abs = resolvePdfUrl(embedUrl);
          const embedded = abs ? await downloadUrlToBuffer(abs, 2) : null;
          if (embedded) {
            console.log('[Homelegance] PDF via embed inside print report', {
              bytes: embedded.length,
            });
            return embedded;
          }
        }

        const printed = await tmp.pdf({
          format: 'Letter',
          printBackground: true,
          margin: { top: '0.25in', right: '0.25in', bottom: '0.25in', left: '0.25in' },
        });
        if (printed?.length > 5000) {
          console.log('[Homelegance] PDF via print-report page.pdf', {
            bytes: printed.length,
            noCopy: target === noCopy,
          });
          return Buffer.from(printed);
        }
      }
    } catch (e) {
      console.warn('[Homelegance] print-report render failed:', e.message || e);
    } finally {
      await tmp.close().catch(() => {});
    }
    return null;
  }

  /**
   * GET url only if response is a real application/pdf.
   * Never Chromium page.pdf / Skia (that uploaded the broken S3 file).
   */
  async function downloadUrlToBuffer(url, depth = 0) {
    if (!url || depth > 3) return null;
    const cleanUrl = String(url).replace(/%0A/gi, '').replace(/\r?\n/g, '');
    // HTML print/report pages are not PDFs — handled by Pdf Export click path
    if (/printSalesOrderReport|\.htm(\?|$)/i.test(cleanUrl)) return null;

    const resp = await page.request.get(cleanUrl, {
      timeout: 90000,
      headers: {
        Accept: 'application/pdf,application/octet-stream,*/*',
        Referer: page.url(),
      },
    });
    const status = resp.status();
    const body = Buffer.from(await resp.body());
    const ctype = String(resp.headers()['content-type'] || '').toLowerCase();
    const pdf = asPdfBuffer(body);
    console.log('[Homelegance] download GET', {
      status,
      ctype,
      bytes: body.length,
      isPdf: Boolean(pdf),
      url: cleanUrl.slice(0, 160),
    });
    if (status >= 200 && status < 400 && pdf) return pdf;
    return null;
  }

  /** Read Playwright download stream into a PDF buffer (memory only). */
  async function readDownloadBuffer(download) {
    const stream = await download.createReadStream();
    if (!stream) return null;
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    return asPdfBuffer(raw) || raw;
  }

  /**
   * Real Download-column flow:
   * 1) click PDF icon → erpla salesOrder2 HTML report
   * 2) click Pdf Export (.exportBtn / doExportSalesOrder)
   * 3) capture SSH….pdf download bytes → S3
   * Never Chromium page.pdf (that was the broken Skia file on S3).
   */
  async function clickDownloadToBuffer() {
    let downloadBuf = null;
    let capturedUrl = null;

    const popupPromise = page.context().waitForEvent('page', { timeout: 30000 }).catch(() => null);
    const clicked = await clickOpenOrdersDownloadPdf(page, po);
    const popup = await popupPromise;

    if (!popup) {
      await closeExtraTabs();
      return { buf: null, url: null, clicked: Boolean(clicked?.clicked) };
    }

    try {
      await popup.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      // Wait until ERP report UI is ready (export button)
      await popup
        .waitForSelector('.exportBtn, input.exportBtn, #spanFormat', { timeout: 30000 })
        .catch(() => {});
      await popup.waitForTimeout(1500);
      capturedUrl = popup.url();

      // Prefer network PDF from doExportSalesOrder + Playwright download event
      const downloadPromise = popup
        .waitForEvent('download', { timeout: 45000 })
        .then((d) => readDownloadBuffer(d))
        .catch(() => null);

      const exportRespPromise = popup
        .waitForResponse(
          (r) => {
            const u = r.url();
            const ct = String(r.headers()['content-type'] || '').toLowerCase();
            return (
              /doExportSalesOrder|exportformat=pdf/i.test(u) ||
              /application\/pdf/i.test(ct)
            );
          },
          { timeout: 45000 }
        )
        .catch(() => null);

      const exportClicked = await popup.evaluate(() => {
        const btn =
          document.querySelector('input.exportBtn, .exportBtn') ||
          [...document.querySelectorAll('input, a, button')].find((el) =>
            /doExportSalesOrder|Pdf\s*Export/i.test(
              `${el.getAttribute('onclick') || ''} ${el.textContent || ''} ${el.className || ''}`
            )
          );
        if (!btn) return false;
        if (typeof window.doExportSalesOrder === 'function') {
          window.doExportSalesOrder();
          return 'doExportSalesOrder()';
        }
        btn.click();
        return btn.className || btn.tagName;
      });
      console.log('[Homelegance] Pdf Export clicked', { exportClicked, url: String(capturedUrl).slice(0, 160) });

      const fromDownload = await downloadPromise;
      if (fromDownload?.length && asPdfBuffer(fromDownload)) {
        downloadBuf = asPdfBuffer(fromDownload);
        console.log('[Homelegance] PDF via Pdf Export download', {
          bytes: downloadBuf.length,
        });
      }

      if (!downloadBuf) {
        const exportResp = await exportRespPromise;
        if (exportResp) {
          const body = Buffer.from(await exportResp.body().catch(() => Buffer.alloc(0)));
          const pdf = asPdfBuffer(body);
          if (pdf) {
            downloadBuf = pdf;
            capturedUrl = exportResp.url();
            console.log('[Homelegance] PDF via doExportSalesOrder response', {
              bytes: pdf.length,
              url: String(capturedUrl).slice(0, 160),
            });
          }
        }
      }

      // Last resort: GET export URL if we know sales order #
      if (!downloadBuf && salesOrder) {
        const exportUrl = `https://erpla.homelegance.com/j/s/salesOrder/doExportSalesOrder/${encodeURIComponent(
          salesOrder
        )}?exportformat=pdf&fileName=${encodeURIComponent(salesOrder)}`;
        try {
          const resp = await popup.request.get(exportUrl, {
            timeout: 90000,
            headers: { Accept: 'application/pdf,*/*', Referer: popup.url() },
          });
          const pdf = asPdfBuffer(Buffer.from(await resp.body()));
          if (pdf) {
            downloadBuf = pdf;
            capturedUrl = exportUrl;
            console.log('[Homelegance] PDF via export GET', { bytes: pdf.length });
          }
        } catch (e) {
          console.warn('[Homelegance] export GET failed:', e.message || e);
        }
      }
    } catch (e) {
      console.warn('[Homelegance] popup export capture failed:', e.message || e);
    } finally {
      await popup.close().catch(() => {});
      await closeExtraTabs();
    }

    if (downloadBuf?.length) {
      return { buf: downloadBuf, url: resolvePdfUrl(capturedUrl || null), clicked: true };
    }
    return {
      buf: null,
      url: resolvePdfUrl(capturedUrl || clicked?.href || null),
      clicked: Boolean(clicked?.clicked),
    };
  }

  async function pushBuffer(buf, source, sourceUrl = null) {
    const doc = await uploadPurchasePdfBuffer(buf, {
      brand,
      orderId,
      safePo,
      salesOrder,
      stamp,
      source,
      purchaseOrder: po,
      salesOrder2Url: sourceUrl || absPdfUrl || null,
      marketplace,
    });
    docs.push(doc);
    return doc;
  }

  let pdfUrl = absPdfUrl;
  let buf = null;

  // A) Have href → GET bytes only (no browser tab / no Chrome PDF viewer)
  if (pdfUrl) {
    try {
      buf = await downloadUrlToBuffer(pdfUrl);
    } catch (e) {
      console.warn('[Homelegance] GET pdf failed:', e.message || e);
    }
  }

  // B) No href or GET failed → click Download column → download/buffer
  if (!buf) {
    const clicked = await clickDownloadToBuffer();
    if (clicked.url) pdfUrl = clicked.url;
    if (clicked.buf) buf = clicked.buf;
    if (!clicked.clicked && !buf) {
      await closeExtraTabs();
      return {
        ok: false,
        error: `Could not click Download PDF for Purchase Order # ${po}`,
        searched,
        salesOrder,
        docs: [],
      };
    }
  }

  await closeExtraTabs();

  if (!pdfUrl && !buf) {
    return {
      ok: false,
      error: `No salesOrder2 URL for Purchase Order # ${po}`,
      searched,
      salesOrder,
      docs: [],
    };
  }

  // C) memory buffer → S3 only (no local disk — server-safe)
  if (buf) {
    try {
      await pushBuffer(buf, 'open-orders-download-salesOrder2', pdfUrl);
    } catch (e) {
      console.warn('[Homelegance] S3 upload failed:', e.message || e);
    }
  }

  await closeExtraTabs();

  return {
    ok: docs.length > 0,
    searched,
    salesOrder,
    purchaseOrder: po,
    salesOrder2Url: pdfUrl,
    docs,
    error: docs.length
      ? null
      : 'Download did not return a PDF buffer — check Download link / session',
  };
}

/** Read Playwright download into memory (no disk). */
async function downloadEventToBuffer(download) {
  const stream = await download.createReadStream();
  if (!stream) return null;
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Fallback: PDF buttons/links on the confirm page itself.
 * Buffer only — never write local files (server-safe).
 */
async function captureOrderPdf(
  page,
  {
    orderNo,
    downloadPromise = null,
    orderId = null,
    brand = 'Homelegance',
    marketplace = 'Giga',
  } = {}
) {
  const docs = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = String(orderNo || 'HL').replace(/[^\w.-]+/g, '_');

  async function pushDownloadBuf(buf, source) {
    if (!buf?.length) return;
    if (orderId) {
      const doc = await uploadPurchasePdfBuffer(buf, {
        brand,
        orderId,
        safePo: base,
        salesOrder: null,
        stamp,
        source,
        purchaseOrder: orderNo || null,
        salesOrder2Url: null,
        marketplace,
      });
      docs.push(doc);
      return;
    }
    docs.push({
      type: 'pdf',
      source,
      fileName: buildOrderDocFileName({
        marketplace,
        orderId: orderNo || base,
        kind: 'SalesOrder',
      }),
      filePath: null,
      url: null,
      _buffer: buf,
    });
  }

  // 1) Playwright download event (started before Confirm click)
  if (downloadPromise) {
    try {
      const download = await Promise.race([
        downloadPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('download timeout')), 20000)),
      ]);
      const buf = await downloadEventToBuffer(download);
      await pushDownloadBuf(buf, 'download');
      console.log('[Homelegance step4] PDF download → buffer', { bytes: buf?.length || 0 });
    } catch (e) {
      console.log('[Homelegance step4] no download event:', e.message || e);
    }
  }

  // 2) Click common PDF / print / document buttons if present
  if (!docs.length) {
    const pdfClick = await clickVisibleButton(
      page,
      [
        'PDF',
        'Download PDF',
        'Download',
        'Print',
        'Print Order',
        'View PDF',
        'Order PDF',
        'Document',
      ],
      { timeoutMs: 5000 }
    );
    if (pdfClick) {
      try {
        const download = await page.waitForEvent('download', { timeout: 15000 });
        const buf = await downloadEventToBuffer(download);
        await pushDownloadBuf(buf, 'button:' + pdfClick);
      } catch {
        /* may have opened a tab instead */
      }
    }
  }

  // 3) PDF link on page (href)
  const hrefs = await page
    .evaluate(() => {
      const links = [...document.querySelectorAll('a[href], embed[src], iframe[src], object[data]')];
      return links
        .map((el) => el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data') || '')
        .filter((h) => /\.pdf($|\?)/i.test(h) || /pdf|print|document/i.test(h))
        .slice(0, 5);
    })
    .catch(() => []);

  for (const href of hrefs) {
    const abs = href.startsWith('http')
      ? href
      : new URL(href, getSiteOrigin()).toString();
    if (!docs.some((d) => d.url === abs)) {
      docs.push({
        type: 'pdf',
        source: 'link',
        fileName: null,
        filePath: null,
        url: abs,
      });
    }
  }

  // 4) New tab with PDF
  try {
    const context = page.context();
    const pages = context.pages();
    for (const p of pages) {
      if (p === page) continue;
      const u = p.url() || '';
      if (/\.pdf($|\?)/i.test(u) || /pdf|print/i.test(u)) {
        docs.push({
          type: 'pdf',
          source: 'tab',
          fileName: null,
          filePath: null,
          url: u,
        });
      }
    }
  } catch {
    /* ignore */
  }

  return docs;
}

/**
 * @param {{ cartItems?: Array, dryRun?: boolean, stopBeforeConfirm?: boolean, orderJson?: object, listingJson?: object, marketplace?: string }} opts
 * stopBeforeConfirm: run browser through Confirm Order page, do NOT click Confirm Order / place / PDF
 */
export async function runStep4Checkout(opts = {}) {
  const {
    cartItems = [],
    dryRun = false,
    stopBeforeConfirm = false,
    orderJson = null,
    listingJson = null,
    marketplace = null,
  } = opts;
  const marketName =
    marketplace ||
    orderJson?.marketplace ||
    orderJson?.marketPlace ||
    listingJson?.marketplace ||
    'Giga';

  const result = {
    step: 4,
    name: 'checkout',
    success: false,
    dryRun: Boolean(dryRun),
    stopBeforeConfirm: Boolean(stopBeforeConfirm),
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
      shipping: {
        po: buildPoNumber(orderJson, marketName),
        type: shippingTypePreference(),
        estimatedDate: 'first_selectable',
        specialInstructions: '',
      },
      note: stopBeforeConfirm
        ? 'Dry run plan — would stop on Confirm Order page (no place)'
        : 'Dry run — Unsubmitted→Checkout→Shipping→Confirm not executed',
      hasOrderJson: Boolean(orderJson),
      hasListingJson: Boolean(listingJson),
    };
    if (!result.success) result.error = 'Dry run — no cart lines ready for checkout';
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

  const stepsLog = [];

  try {
    const opened = await openNewestUnsubmittedOrStayOnDraft(page);
    stepsLog.push({ openDraft: opened });
    if (opened.mode === 'no_draft') {
      result.error = opened.error || 'Could not open draft order';
      result.checkout = { steps: stepsLog };
      return result;
    }

    // Proceed to Checkout (disabled until lines valid — wait briefly)
    if (opened.mode !== 'wizard') {
      const deadline = Date.now() + 20000;
      let proceeded = null;
      while (Date.now() < deadline) {
        proceeded = await clickVisibleButton(page, ['Proceed to Checkout'], { timeoutMs: 2000 });
        if (proceeded) break;
        // Already past this button?
        if (await page.locator('button:has-text("Continue")').count()) break;
        await page.waitForTimeout(500);
      }
      stepsLog.push({ proceedToCheckout: proceeded || 'skipped_or_already_in_wizard' });
      await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
      await page.waitForTimeout(800);
    }

    // Shopping Cart → Continue
    const onCart =
      (await page.locator('text=Shopping Cart').count()) > 0 ||
      (await page.locator('button:has-text("Move to Back Order")').count()) > 0;
    if (onCart || (await page.locator('button:has-text("Continue")').count()) > 0) {
      const cont1 = await clickVisibleButton(page, ['Continue'], { timeoutMs: 15000 });
      stepsLog.push({ shoppingCartContinue: cont1 });
      if (!cont1) {
        result.error = 'Shopping Cart: Continue button not found / disabled';
        result.checkout = { steps: stepsLog, summary: await scrapeCheckoutSummary(page) };
        return result;
      }
      await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
      await page.waitForTimeout(800);
    }

    // Confirm Shipping Information
    await waitForAnyText(page, ['Confirm Shipping', 'Shipping Type', 'PO#'], 20000);
    const shipping = await fillShippingForm(page, orderJson || {}, marketName);
    stepsLog.push({ shipping });

    // After PO / WILL CALL / first selectable date / Ship To popup / blank Special Instructions → Continue
    await page.waitForTimeout(1500);
    const cont2 = await clickVisibleButton(page, ['Continue'], { timeoutMs: 20000 });
    stepsLog.push({ shippingContinue: cont2 });

    if (cont2) {
      await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
      await page.waitForTimeout(800);
      // Surcharge Fee: $X.XX dialog → OK
      const surchargeOk = await dismissSurchargeFeeDialog(page, { timeoutMs: 8000 });
      stepsLog.push({ surchargeFeeOk: surchargeOk });
    }

    // Land on Confirm Order page — rehearsal stops here (no place / no payment)
    const onConfirmPage =
      (await page.locator('button:has-text("Confirm Order")').count()) > 0 ||
      (await page.locator('text=Confirm Order').count()) > 0 ||
      /confirmOrder/i.test(page.url());

    if (stopBeforeConfirm) {
      const summary = await scrapeCheckoutSummary(page);
      result.success = Boolean(cont2 || onConfirmPage);
      result.checkout = {
        placed: false,
        stoppedBeforeConfirm: true,
        itemCount: readyItems.length,
        lines: readyItems.map((i) => ({
          subSku: i.subSku,
          qtyAdded: i.qtyAdded,
          unitPrice: i.unitPrice ?? null,
          totalPrice: i.totalPrice ?? null,
        })),
        shipping,
        summary,
        pdfDocs: [],
        docUrls: [],
        steps: stepsLog,
        finalUrl: page.url(),
        note: 'Rehearsal — stopped before Confirm Order (order NOT placed)',
      };
      if (!result.success) {
        result.error = 'Could not reach Confirm Order page';
      } else {
        console.log('[Homelegance step4] STOPPED before Confirm Order — browser left open for review');
      }
      return result;
    }

    if (!cont2 && !onConfirmPage) {
      result.error = 'Shipping form: Continue not found';
      result.checkout = { steps: stepsLog, summary: await scrapeCheckoutSummary(page) };
      return result;
    }

    // Final Confirm Order (not "Save as Unsubmitted Order")
    const confirmed = await clickVisibleButton(page, ['Confirm Order'], { timeoutMs: 20000 });
    stepsLog.push({ confirmOrder: confirmed });
    if (!confirmed) {
      result.error = 'Confirm Order button not found';
      result.checkout = { steps: stepsLog, summary: await scrapeCheckoutSummary(page) };
      return result;
    }

    await page.waitForLoadState('domcontentloaded', { timeout: getPageLoadMs() }).catch(() => {});
    await page.waitForTimeout(1200);

    // Surcharge Fee dialog → OK
    const surchargeAfterConfirm = await dismissSurchargeFeeDialog(page, { timeoutMs: 8000 });
    stepsLog.push({ surchargeFeeOkAfterConfirm: surchargeAfterConfirm });
    await clickVisibleButton(page, ['OK', 'Ok'], { timeoutMs: 2500 }).catch(() => {});

    // Identify our order by Purchase Order # (= shipping.po we filled) → Save as PDF
    const poForPdf = shipping?.po || null;
    let pdfDocs = [];
    let openOrdersPdf = null;
    if (poForPdf) {
      const orderIdForPdf = String(
        orderJson?.orderNo || orderJson?.order_no || poForPdf.replace(/^[A-Z]+-/, '') || ''
      ).trim();
      openOrdersPdf = await downloadPdfViaOpenOrders(page, poForPdf, {
        orderId: orderIdForPdf,
        brand: 'Homelegance',
        marketplace,
      });
      stepsLog.push({
        openOrdersPdf: {
          ok: openOrdersPdf.ok,
          salesOrder: openOrdersPdf.salesOrder || null,
          purchaseOrder: openOrdersPdf.purchaseOrder || poForPdf,
          s3: (openOrdersPdf.docs || []).map((d) => d.relativePath || d.url).filter(Boolean),
          error: openOrdersPdf.error || null,
        },
      });
      pdfDocs = openOrdersPdf.docs || [];
    }

    // Fallback if Open Orders path missed the file
    if (!pdfDocs.length) {
      const fallback = await captureOrderPdf(page, {
        orderNo: poForPdf,
        orderId: orderIdForPdf,
        brand: 'Homelegance',
        marketplace,
      });
      pdfDocs = fallback;
      stepsLog.push({ pdfFallback: fallback.length });
    }

    const summary = await scrapeCheckoutSummary(page);
    const bodyText = await page.locator('body').innerText().catch(() => '');
    const looksOk =
      /confirm(ed)?|success|thank you|order\s*(number|#|no)/i.test(bodyText) ||
      /open\s*orders|past\s*orders|record\s*detail/i.test(bodyText) ||
      Boolean(stepsLog.find((s) => s.confirmOrder));

    result.success = Boolean(looksOk || stepsLog.some((s) => s.confirmOrder));
    result.checkout = {
      placed: result.success,
      itemCount: readyItems.length,
      lines: readyItems.map((i) => ({
        subSku: i.subSku,
        qtyAdded: i.qtyAdded,
        unitPrice: i.unitPrice ?? null,
        totalPrice: i.totalPrice ?? null,
      })),
      shipping,
      summary,
      pdfDocs,
      docUrls: pdfDocs.map((d) => d.url || d.fileName || d.filePath).filter(Boolean),
      salesOrder: openOrdersPdf?.salesOrder || null,
      purchaseOrder: poForPdf,
      steps: stepsLog,
      finalUrl: page.url(),
    };

    if (!result.success) {
      result.error = 'Confirm Order clicked but success page not detected';
    } else {
      console.log('[Homelegance step4] order placed', {
        po: shipping?.po,
        salesOrder: openOrdersPdf?.salesOrder,
        total: summary?.totalPrice,
        pdfs: pdfDocs.length,
        url: page.url(),
      });
    }
  } catch (err) {
    result.error = err.message || String(err);
    result.checkout = { steps: stepsLog, error: result.error };
    console.error('[Homelegance step4] failed', err);
  }

  return result;
}

/**
 * Standalone: login → Open Orders → search Purchase Order # → Download column PDF (salesOrder2) → S3.
 * Used by the UI "Download brand PO PDF" button.
 */
export async function runFetchSalesOrderPdf(opts = {}) {
  const orderJson = opts.orderJson || {};
  const marketplace = opts.marketplace || orderJson.marketplace || 'Giga';
  const brand = String(opts.brand || 'Homelegance').trim() || 'Homelegance';
  const orderId = String(
    opts.orderId || orderJson?.orderNo || orderJson?.order_no || ''
  ).trim();
  const po = resolvePurchaseOrder(orderJson, marketplace, opts.purchaseOrder);

  const result = {
    success: false,
    purchaseOrder: po,
    salesOrder: null,
    pdfDocs: [],
    error: null,
  };

  if (!po) {
    result.error = 'No Purchase Order # (PO#) to search';
    return result;
  }

  const login = await runStep1Login({ dryRun: false });
  if (!login.success) {
    result.error = login.error || 'Homelegance login failed';
    return result;
  }

  const page = getBrowserSession().page;
  if (!page) {
    result.error = 'Browser page missing after login';
    await closeBrowserSession();
    return result;
  }

  try {
    const pdf = await downloadPdfViaOpenOrders(page, po, {
      orderId: orderId || po.replace(/^[A-Z]+-/, ''),
      brand,
      marketplace,
    });
    result.salesOrder = pdf.salesOrder || null;
    result.pdfDocs = pdf.docs || [];
    result.success = Boolean(pdf.ok && result.pdfDocs.length);
    result.error = result.success ? null : pdf.error || 'PDF download failed';
    console.log('[Homelegance] fetch sales/PO PDF', {
      po,
      salesOrder: result.salesOrder,
      ok: result.success,
      files: result.pdfDocs.map((d) => d.fileName),
      s3: result.pdfDocs.map((d) => d.relativePath || d.url).filter(Boolean),
    });
  } catch (err) {
    result.error = err.message || String(err);
  } finally {
    await closeBrowserSession();
  }

  return result;
}
