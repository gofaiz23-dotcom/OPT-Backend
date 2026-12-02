import prisma from '../../config/database.js';

export async function findByOrderId(orderId) {
  return prisma.addToCartOrder.findUnique({
    where: { orderId: String(orderId) },
  });
}

/** Rows for many orderIds (queue Docs / JSON enrichment). */
export async function findByOrderIds(orderIds = []) {
  const ids = [...new Set((orderIds || []).map((id) => String(id || '').trim()).filter(Boolean))].slice(
    0,
    500
  );
  if (ids.length === 0) return [];
  // Keep payload small — queue only needs status + homeleganceOrder (place-order S3 PDFs)
  return prisma.addToCartOrder.findMany({
    where: { orderId: { in: ids } },
    select: {
      orderId: true,
      brand: true,
      marketplace: true,
      addedToCart: true,
      status: true,
      errorMessage: true,
      orderJson: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function findById(id) {
  return prisma.addToCartOrder.findUnique({
    where: { id: Number(id) },
  });
}

export async function list({ marketplace, brand, addedToCart, status, take = 50, skip = 0 } = {}) {
  const where = {};
  if (marketplace) where.marketplace = String(marketplace);
  if (brand) where.brand = String(brand);
  if (typeof addedToCart === 'boolean') where.addedToCart = addedToCart;
  if (status) where.status = String(status);

  const [rows, total] = await Promise.all([
    prisma.addToCartOrder.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(Number(take) || 50, 1), 200),
      skip: Math.max(Number(skip) || 0, 0),
    }),
    prisma.addToCartOrder.count({ where }),
  ]);

  return { rows, total };
}

export async function upsertPending({ orderId, brand, marketplace, listingJson, orderJson }) {
  return prisma.addToCartOrder.upsert({
    where: { orderId: String(orderId) },
    create: {
      orderId: String(orderId),
      brand: String(brand),
      marketplace: String(marketplace),
      listingJson,
      orderJson,
      cartItems: [],
      addedToCart: false,
      status: 'pending',
      errorMessage: null,
    },
    update: {
      brand: String(brand),
      marketplace: String(marketplace),
      listingJson,
      orderJson,
      cartItems: [],
      addedToCart: false,
      status: 'pending',
      errorMessage: null,
    },
  });
}

export async function markAdding(orderId) {
  return prisma.addToCartOrder.update({
    where: { orderId: String(orderId) },
    data: { status: 'adding', errorMessage: null },
  });
}

export async function markResult(
  orderId,
  { cartItems, addedToCart, status, errorMessage, orderJson }
) {
  const data = {
    cartItems,
    addedToCart: Boolean(addedToCart),
    status: String(status),
    errorMessage: errorMessage || null,
  };
  // Persist cart result into orderJson as well (orderJson.addToCart)
  if (orderJson != null && typeof orderJson === 'object') {
    data.orderJson = orderJson;
  }
  return prisma.addToCartOrder.update({
    where: { orderId: String(orderId) },
    data,
  });
}

export default {
  findByOrderId,
  findByOrderIds,
  findById,
  list,
  upsertPending,
  markAdding,
  markResult,
};
