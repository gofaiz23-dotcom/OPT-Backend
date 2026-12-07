/**
 * In-process lock: same orderId cannot run twice (automate or single action).
 * Pair with DB tryClaimOrderJob for multi-user / multi-request safety.
 */
const locks = new Set();

export function isOrderJobLocked(orderId) {
  const id = String(orderId || '').trim();
  return Boolean(id) && locks.has(id);
}

/** @returns {boolean} true if this caller now owns the lock */
export function tryLockOrderJob(orderId) {
  const id = String(orderId || '').trim();
  if (!id) return false;
  if (locks.has(id)) return false;
  locks.add(id);
  return true;
}

export function unlockOrderJob(orderId) {
  const id = String(orderId || '').trim();
  if (id) locks.delete(id);
}
