import prisma from '../config/database.js';

const STEP_PENDING = 'pending';

export async function createRun({
  orderId,
  brand,
  marketplace,
  userId = null,
  userEmail = null,
}) {
  return prisma.status.create({
    data: {
      orderId: String(orderId),
      brand: String(brand),
      marketplace: String(marketplace),
      addToCartStatus: STEP_PENDING,
      placeOrderStatus: STEP_PENDING,
      downloadPurchaseOrderDocStatus: STEP_PENDING,
      downloadDocsStatus: STEP_PENDING,
      addToQueueStatus: STEP_PENDING,
      success: null,
      errorStep: null,
      errorMessage: null,
      userId: userId != null ? Number(userId) : null,
      userEmail: userEmail ? String(userEmail) : null,
    },
  });
}

export async function findById(id) {
  return prisma.status.findUnique({ where: { id: Number(id) } });
}

export async function findLatestByOrderId(orderId) {
  return prisma.status.findFirst({
    where: { orderId: String(orderId) },
    orderBy: { createdAt: 'desc' },
  });
}

/** Latest Status row per orderId (for queue Status column). */
export async function findLatestByOrderIds(orderIds = []) {
  const ids = [...new Set((orderIds || []).map((id) => String(id || '').trim()).filter(Boolean))].slice(
    0,
    500
  );
  if (ids.length === 0) return [];

  const rows = await prisma.status.findMany({
    where: { orderId: { in: ids } },
    orderBy: { createdAt: 'desc' },
  });

  const latestByOrderId = new Map();
  for (const row of rows) {
    if (!latestByOrderId.has(row.orderId)) {
      latestByOrderId.set(row.orderId, row);
    }
  }
  return Array.from(latestByOrderId.values());
}

export async function listByOrderId(orderId, { take = 20 } = {}) {
  return prisma.status.findMany({
    where: { orderId: String(orderId) },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(Number(take) || 20, 1), 100),
  });
}

export async function list({ brand, marketplace, success, take = 50, skip = 0 } = {}) {
  const where = {};
  if (brand) where.brand = String(brand);
  if (marketplace) where.marketplace = String(marketplace);
  if (success === true || success === false) where.success = success;

  const [rows, total] = await Promise.all([
    prisma.status.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(Number(take) || 50, 1), 200),
      skip: Math.max(Number(skip) || 0, 0),
    }),
    prisma.status.count({ where }),
  ]);
  return { rows, total };
}

export async function updateRun(id, data) {
  return prisma.status.update({
    where: { id: Number(id) },
    data: {
      ...data,
      updatedAt: new Date(),
    },
  });
}

export default {
  createRun,
  findById,
  findLatestByOrderId,
  findLatestByOrderIds,
  listByOrderId,
  list,
  updateRun,
};
