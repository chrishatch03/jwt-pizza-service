const express = require('express');
const config = require('../config.js');
const { Role, DB } = require('../database/database.js');
const { authRouter } = require('./authRouter.js');
const { asyncHandler, StatusCodeError } = require('../endpointHelper.js');
const metrics = require('../metrics.js');
const logger = require('../logger.js');

const orderRouter = express.Router();

orderRouter.docs = [
  {
    method: 'GET',
    path: '/api/order/menu',
    description: 'Get the pizza menu',
    example: `curl localhost:3000/api/order/menu`,
    response: [{ id: 1, title: 'Veggie', image: 'pizza1.png', price: 0.0038, description: 'A garden of delight' }],
  },
  {
    method: 'PUT',
    path: '/api/order/menu',
    requiresAuth: true,
    description: 'Add an item to the menu',
    example: `curl -X PUT localhost:3000/api/order/menu -H 'Content-Type: application/json' -d '{ "title":"Student", "description": "No topping, no sauce, just carbs", "image":"pizza9.png", "price": 0.0001 }'  -H 'Authorization: Bearer tttttt'`,
    response: [{ id: 1, title: 'Student', description: 'No topping, no sauce, just carbs', image: 'pizza9.png', price: 0.0001 }],
  },
  {
    method: 'GET',
    path: '/api/order',
    requiresAuth: true,
    description: 'Get the orders for the authenticated user',
    example: `curl -X GET localhost:3000/api/order  -H 'Authorization: Bearer tttttt'`,
    response: { dinerId: 4, orders: [{ id: 1, franchiseId: 1, storeId: 1, date: '2024-06-05T05:14:40.000Z', items: [{ id: 1, menuId: 1, description: 'Veggie', price: 0.05 }] }], page: 1 },
  },
  {
    method: 'POST',
    path: '/api/order',
    requiresAuth: true,
    description: 'Create a order for the authenticated user',
    example: `curl -X POST localhost:3000/api/order -H 'Content-Type: application/json' -d '{"franchiseId": 1, "storeId":1, "items":[{ "menuId": 1, "description": "Veggie", "price": 0.05 }]}'  -H 'Authorization: Bearer tttttt'`,
    response: { order: { franchiseId: 1, storeId: 1, items: [{ menuId: 1, description: 'Veggie', price: 0.05 }], id: 1 }, jwt: '1111111111' },
  },
];

// getMenu
orderRouter.get(
  '/menu',
  asyncHandler(async (req, res) => {
    res.send(await DB.getMenu());
  })
);

// addMenuItem
orderRouter.put(
  '/menu',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    if (!req.user.isRole(Role.Admin)) {
      throw new StatusCodeError('unable to add menu item', 403);
    }

    const addMenuItemReq = req.body;
    await DB.addMenuItem(addMenuItemReq);
    res.send(await DB.getMenu());
  })
);

// getOrders
orderRouter.get(
  '/',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    res.json(await DB.getOrders(req.user, req.query.page));
  })
);

// Chaos injection. Admin-only toggle that makes half of all order attempts
// fail with a 500, so alerting and observability can be exercised against a
// realistic failure without changing any real order logic.
let enableChaos = false;

orderRouter.put(
  '/chaos/:state',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    if (req.user.isRole(Role.Admin)) {
      enableChaos = req.params.state === 'true';
    }

    res.json({ chaos: enableChaos });
  })
);

// Registered before createOrder so it runs first; Express matches handlers in
// registration order.
orderRouter.post('/', (req, res, next) => {
  if (enableChaos && Math.random() < 0.5) {
    throw new StatusCodeError('Chaos monkey', 500);
  }
  next();
});

// createOrder
orderRouter.post(
  '/',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    const orderReq = req.body;

    // Harden against client-controlled pricing. Each item arrives with a
    // client-supplied `price`, which must be treated as untrusted: look every
    // item up in the menu by `menuId` and overwrite the price with the
    // authoritative menu value, rejecting items that are not on the menu. This
    // closes the "free pizza" (price:0) and negative-price order exploits.
    const requestedItems = Array.isArray(orderReq.items) ? orderReq.items : [];
    if (requestedItems.length === 0) {
      throw new StatusCodeError('order must contain at least one item', 400);
    }
    const menuById = new Map((await DB.getMenu()).map((m) => [m.id, m]));
    for (const item of requestedItems) {
      const menuItem = menuById.get(item.menuId);
      if (!menuItem) {
        throw new StatusCodeError(`invalid menu item: ${JSON.stringify(item.menuId)}`, 400);
      }
      item.price = menuItem.price;
    }

    const order = await DB.addDinerOrder(req.user, orderReq);

    const factoryReq = { diner: { id: req.user.id, name: req.user.name, email: req.user.email }, order };
    const factoryStart = process.hrtime.bigint();
    const r = await fetch(`${config.factory.url}/api/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${config.factory.apiKey}` },
      body: JSON.stringify(factoryReq),
    });
    const j = await r.json();
    logger.factoryLogger(factoryReq, j, r.status);

    const items = order.items ?? [];
    metrics.pizzaPurchase({
      success: r.ok,
      latencyMs: Number(process.hrtime.bigint() - factoryStart) / 1e6,
      pizzaCount: items.length,
      revenue: r.ok ? items.reduce((sum, item) => sum + (item.price ?? 0), 0) : 0,
    });

    if (r.ok) {
      res.send({ order, followLinkToEndChaos: j.reportUrl, jwt: j.jwt });
    } else {
      res.status(500).send({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: j.reportUrl });
    }
  })
);

module.exports = orderRouter;
