/**
 * Step 4 — Place Homelegance order after cart (observed Shop LA flow):
 *
 *   Unsubmitted Orders → Edit (newest) → Proceed to Checkout
 *   → Shopping Cart → Continue
 *   → Confirm Shipping Information (PO#, WILL CALL/DELIVERY, date, Ship To)
 *   → Confirm Order → Confirm Order
 *   → Surcharge Fee OK (if shown)
 *   → Open Orders: search Purchase Order # (= our PO#) → Sales Order # → Record Detail → Save as PDF
 *
 * URLs seen:
 *   /nmember/tablePageInit.htm?...          Unsubmitted / Open Orders
 *   /nmember/shopOrderManage.htm?...        Create / edit draft
 *   /nmember/confirmOrderInfo.htm?...       Shipping + confirm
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
import { uploadOrderDoc } from '../s3_storage.service.js';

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
 * After place: Open Orders → search Purchase Order # (our PO) → Sales Order # → Save as PDF.
 * That PO# is how we know which row is ours.
 * Then upload to S3: order_downloads/{brand}/{orderId}/purchase_docs/{file}.pdf
 *
 * @param {import('playwright').Page} page
 * @param {string} poNumber
 * @param {{ orderId?: string, brand?: string }} [opts]
 */
export async function downloadPdfViaOpenOrders(page, poNumber, opts = {}) {
  const po = String(poNumber || '').trim();
  if (!po) return { ok: false, error: 'No PO# to search', docs: [] };
  const brand = String(opts.brand || 'Homelegance').trim() || 'Homelegance';
  const orderId = String(
    opts.orderId ||
      opts.orderNo ||
      po.replace(/^[A-Z]+-/, '') ||
      ''
  ).trim();

  const dir = ensurePdfDir();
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

  // Click Sales Order # on the row whose Purchase Order # matches our PO
  const sales = await page.evaluate((poVal) => {
    const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
    const want = norm(poVal);
    const rows = [...document.querySelectorAll('.el-table__body tr')];
    for (const tr of rows) {
      const text = norm(tr.innerText || '');
      if (!text.includes(want)) continue;
      const links = [...tr.querySelectorAll('a')];
      const so = links.find((a) => /^[A-Z]{2,}\d+/i.test((a.textContent || '').trim()));
      const link = so || links[0];
      if (!link) continue;
      link.click();
      return {
        salesOrder: (link.textContent || '').trim(),
        cells: [...tr.querySelectorAll('td')].map((td) => (td.innerText || '').trim()),
      };
    }
    return null;
  }, po);

  if (!sales?.salesOrder) {
    return {
      ok: false,
      error: `No Open Orders row for Purchase Order # ${po}`,
      searched,
      rowReady,
      docs: [],
    };
  }
  await page.waitForTimeout(2000);

  // Wait for Record Detail + Save as PDF
  for (let i = 0; i < 10; i++) {
    const ready = await page.evaluate(
      () =>
        [...document.querySelectorAll('button, .el-button')].some((b) =>
          /Save\s*as\s*PDF/i.test((b.textContent || '').trim())
        ) && /Record\s*Detail/i.test(document.body.innerText || '')
    );
    if (ready) break;
    await page.waitForTimeout(500);
  }

  const downloadPromise = page.waitForEvent('download', { timeout: 30000 }).catch(() => null);
  const pdfClicked = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.el-dialog__wrapper, .el-dialog, [role="dialog"]')].filter(
      (d) => {
        const s = window.getComputedStyle(d);
        return s.display !== 'none' && s.visibility !== 'hidden';
      }
    );
    const roots = dialogs.length ? dialogs : [document.body];
    for (const root of roots) {
      const btn = [...root.querySelectorAll('button, .el-button')].find((b) =>
        /Save\s*as\s*PDF/i.test((b.textContent || '').trim())
      );
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  });

  if (!pdfClicked) {
    const fallback = await clickVisibleButton(page, ['Save as PDF'], { timeoutMs: 8000 });
    if (!fallback) {
      return {
        ok: false,
        error: 'Save as PDF not found in Record Detail',
        salesOrder: sales.salesOrder,
        docs: [],
      };
    }
  }

  const docs = [];
  try {
    const download = await downloadPromise;
    if (download) {
      const suggested = download.suggestedFilename?.() || `${safePo}-${stamp}.pdf`;
      const localName = suggested.endsWith('.pdf') ? suggested : `${suggested}.pdf`;
      const filePath = path.join(dir, localName);
      await download.saveAs(filePath);

      const doc = {
        type: 'pdf',
        source: 'open-orders-save-as-pdf',
        fileName: path.basename(filePath),
        filePath,
        url: null,
        s3Key: null,
        relativePath: null,
        purchaseOrder: po,
        salesOrder: sales.salesOrder,
        brand,
        orderId: orderId || null,
      };

      // S3: order_downloads/{brand}/{orderId}/purchase_docs/{file}
      if (orderId) {
        try {
          const s3Name = `${safePo}-${sales.salesOrder || 'SO'}-${stamp}.pdf`;
          const uploaded = await uploadOrderDoc({
            brand,
            orderId,
            docFolder: 'purchase_docs',
            fileName: s3Name,
            filePath,
            contentType: 'application/pdf',
          });
          if (uploaded) {
            doc.fileName = s3Name;
            doc.s3Key = uploaded.key;
            doc.relativePath = uploaded.relativePath;
            doc.url = uploaded.url;
          }
        } catch (s3Err) {
          console.warn('[Homelegance] S3 purchase_docs upload failed:', s3Err.message || s3Err);
        }
      } else {
        console.warn('[Homelegance] skip S3 upload — no orderId');
      }

      docs.push(doc);
      console.log('[Homelegance step4] PDF via Open Orders', {
        po,
        salesOrder: sales.salesOrder,
        filePath,
        s3: doc.relativePath || null,
      });
    }
  } catch (e) {
    console.log('[Homelegance step4] Save as PDF download failed:', e.message || e);
  }

  // Close Record Detail
  await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.el-dialog__wrapper')].filter((d) => {
      const s = window.getComputedStyle(d);
      return s.display !== 'none' && /Record\s*Detail/i.test(d.innerText || '');
    });
    for (const d of dialogs) {
      const close = [...d.querySelectorAll('button')].find((b) =>
        /^Close$/i.test((b.textContent || '').trim())
      );
      close?.click();
      d.querySelector('.el-dialog__headerbtn')?.click();
    }
  });
  await page.waitForTimeout(500);

  return {
    ok: docs.length > 0,
    searched,
    salesOrder: sales.salesOrder,
    purchaseOrder: po,
    docs,
    error: docs.length ? null : 'PDF download did not start after Save as PDF',
  };
}

/**
 * Fallback: PDF buttons/links on the confirm page itself.
 */
async function captureOrderPdf(page, { orderNo, downloadPromise = null } = {}) {
  const docs = [];
  const dir = ensurePdfDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = String(orderNo || 'HL').replace(/[^\w.-]+/g, '_');

  // 1) Playwright download event (started before Confirm click)
  if (downloadPromise) {
    try {
      const download = await Promise.race([
        downloadPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('download timeout')), 20000)),
      ]);
      const suggested = download.suggestedFilename?.() || `${base}-${stamp}.pdf`;
      const filePath = path.join(dir, suggested.endsWith('.pdf') ? suggested : `${suggested}.pdf`);
      await download.saveAs(filePath);
      docs.push({
        type: 'pdf',
        source: 'download',
        fileName: path.basename(filePath),
        filePath,
        url: null,
      });
      console.log('[Homelegance step4] PDF downloaded', filePath);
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
        const suggested = download.suggestedFilename?.() || `${base}-${stamp}.pdf`;
        const filePath = path.join(dir, suggested.endsWith('.pdf') ? suggested : `${suggested}.pdf`);
        await download.saveAs(filePath);
        docs.push({
          type: 'pdf',
          source: 'button:' + pdfClick,
          fileName: path.basename(filePath),
          filePath,
          url: null,
        });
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
      const fallback = await captureOrderPdf(page, { orderNo: poForPdf });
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
 * Standalone: login → Open Orders → search Purchase Order # → Save as PDF.
 * Used by the UI "Download sales / purchase order PDF" button.
 */
export async function runFetchSalesOrderPdf(opts = {}) {
  const orderJson = opts.orderJson || {};
  const marketplace = opts.marketplace || orderJson.marketplace || 'Giga';
  const brand = String(opts.brand || 'Homelegance').trim() || 'Homelegance';
  const orderId = String(
    opts.orderId || orderJson?.orderNo || orderJson?.order_no || ''
  ).trim();
  const po = String(opts.purchaseOrder || buildPoNumber(orderJson, marketplace)).trim();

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
