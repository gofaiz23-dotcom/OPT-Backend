# opt_backend

Node.js (Express) MVC service for **Homelegance add-to-cart** automation used by OPT orders.

## Stack

- Express 5 + Prisma + PostgreSQL (Node DB)
- JWT / `INTERNALAPIKEY` auth (same pattern as Giga_Backend)
- Playwright Chrome login + cart (ported from Giga Homelegance scraper)

## Setup

```bash
cd opt_backend
npm install
npx playwright install chrome
npx prisma db push
npm run dev
```

## Auth

Send either:

- `Authorization: Bearer <access_token>` (same `JWT_SECRET` as Node/Giga), or
- `INTERNALAPIKEY: <key>` header

## Folder layout (brand-scoped MVC)

```text
src/
  config/homelegance/settings.js
  middlewares/homelegance/auth.js
  utils/homelegance/...
  models/homelegance/...
  controllers/homelegance/...
  services/homelegance/...
  routes/homelegance/...
```

Shared app pieces stay at `config/database.js`, `middlewares/auth.js`, `utils/jwt.js`.

## APIs

### `POST /api/homelegance/add-to-cart`

Queue add-to-cart for an order (async). Returns `202` when queued.

```json
{
  "orderId": "ORDER-123",
  "brand": "Homelegance",
  "marketplace": "SHOPIFY",
  "listingJson": {},
  "orderJson": {
    "items": [{ "subSku": "ABC-1", "quantity": 2 }]
  },
  "force": false
}
```

### `GET /api/homelegance/add-to-cart/:orderId`

Cart status — which products / how many were added (`cartItems`, `addedToCart`, `status`).

### `GET /api/homelegance/add-to-cart?marketplace=&brand=&addedToCart=&status=`

List rows for UI filtering. UI should only unlock an order when `addedToCart === true` (and docs URLs are present inside `listingJson` / `orderJson`).

## Table `AddToCartOrder`

| Column | Notes |
|--------|--------|
| orderId | unique |
| brand, marketplace | required |
| listingJson, orderJson | required (doc URLs live here) |
| cartItems | JSON of what was added |
| addedToCart | boolean fast gate |
| status | pending / adding / cart_ready / failed / partial |
