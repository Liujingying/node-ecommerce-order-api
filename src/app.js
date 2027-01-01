'use strict';
/**
 * HTTP layer: Express routes for products, orders, admin, webhooks, sync log.
 *
 * The single most important detail in this file is ORDER: the payment
 * webhook route is registered BEFORE express.json(), with express.raw().
 * Signature verification needs the exact bytes the provider signed; if the
 * JSON parser runs first, the body becomes an object and re-serializing it
 * changes whitespace/key order, so verification fails with the famous
 * "No signatures found matching the expected signature" error. Every other
 * route uses normal JSON parsing. (See RESEARCH_NOTES.md, pitfall P1.)
 */
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { signJwt, requireAdmin } = require('./auth');
const {
  listOrders,
  ordersToCsv,
  getOrder,
  createOrder,
  transitionOrder,
  InvalidTransitionError,
} = require('./orders');
const { signPayload, handlePaymentWebhook } = require('./webhook');
const { createCrmPusher, handleCrmReceive } = require('./crm');
const { queueOrderNotification, listNotifications } = require('./notify');

// App factory: dependencies (db, config, CRM pusher) are injected so tests
// can run the whole API against an in-memory database.
function createApp({ db, config, crmPusher }) {
  const pusher = crmPusher || createCrmPusher({ db, config });
  const app = express();
  const adminOnly = requireAdmin(config);

  const syncToCrm = (type) => (order) => pusher.pushOrderEvent(type, order);

  // Health = process up AND database answering. A bare "ok" that stays
  // green while the DB is dead is how webhook endpoints silently eat
  // events until the provider disables them.
  app.get('/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok', mode: config.paymentMode });
    } catch {
      res.status(503).json({ status: 'error', error: 'database unavailable' });
    }
  });

  // Operator status: the numbers a store owner actually asks about --
  // orders by state, sync failures waiting (dead letters), events seen.
  app.get('/api/status', adminOnly, (req, res) => {
    const byStatus = {};
    for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM orders GROUP BY status').all()) {
      byStatus[r.status] = r.c;
    }
    const failedSyncs = db.prepare("SELECT COUNT(*) AS c FROM sync_log WHERE status = 'failed'").get().c;
    const processedEvents = db.prepare('SELECT COUNT(*) AS c FROM processed_events').get().c;
    res.json({ mode: config.paymentMode, ordersByStatus: byStatus, failedSyncs, processedEvents });
  });

  // Reconciliation: webhooks can be lost for good (endpoint down longer
  // than the provider retries, subscription auto-disabled). Providers
  // explicitly tell you not to rely on webhooks alone, so this report
  // lists orders whose paid state never reached the CRM and dead letters
  // awaiting replay -- the gap list an operator works through.
  app.get('/api/reconciliation', adminOnly, (req, res) => {
    const paidNotSynced = db.prepare(`
      SELECT o.id, o.status FROM orders o
      WHERE o.status IN ('paid','shipped','completed','partially_refunded')
        AND NOT EXISTS (
          SELECT 1 FROM sync_log s
          WHERE s.order_id = o.id AND s.type = 'order.paid' AND s.status = 'success'
        ) ORDER BY o.id`).all();
    const deadLetters = db.prepare(
      "SELECT id, event_id, order_id, type, attempts, last_error FROM sync_log WHERE status = 'failed' ORDER BY id"
    ).all().map((r) => ({ id: r.id, eventId: r.event_id, orderId: r.order_id, type: r.type, attempts: r.attempts, lastError: r.last_error }));
    res.json({ paidOrdersMissingCrmSync: paidNotSynced, deadLetters });
  });

  // --- Webhooks: raw body FIRST, before the JSON parser -----------------
  // Signature verification needs the exact bytes the sender signed.
  app.post(
    '/webhooks/payment',
    express.raw({ type: '*/*' }),
    (req, res) => {
      const rawBody = req.body.toString('utf8');
      const result = handlePaymentWebhook(
        db,
        config,
        rawBody,
        req.get('stripe-signature'),
        null,
        // Runs after the event is durably recorded and the state change
        // committed. CRM sync and the confirmation email happen here, NOT
        // before the 200 response: providers use short timeouts, and slow
        // side effects inline are the classic cause of duplicate deliveries.
        async (event, order) => {
          if (!order) return;
          if (event.type === 'payment.succeeded' && order.status === 'paid') {
            queueOrderNotification(db, order, `Order #${order.id} confirmed`,
              `Thanks ${order.customerName}, your payment was received.`);
            await pusher.pushOrderEvent('order.paid', order);
          }
          if (event.type === 'payment.refunded' && ['refunded', 'partially_refunded'].includes(order.status)) {
            queueOrderNotification(db, order, `Order #${order.id} refunded`,
              `Hi ${order.customerName}, your refund is on its way.`);
            await pusher.pushOrderEvent('order.refunded', order);
          }
        }
      );
      res.status(result.status).json(result.body);
    }
  );

  // Mock CRM receiver (in a real project this is the client's CRM endpoint).
  app.post('/mock-crm/receive', express.raw({ type: '*/*' }), (req, res) => {
    const result = handleCrmReceive(
      db,
      config,
      req.body.toString('utf8'),
      req.get('x-crm-signature')
    );
    res.status(result.status).json(result.body);
  });

  app.use(express.json());

  // --- Auth -------------------------------------------------------------
  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    if (username !== config.adminUsername || password !== config.adminPassword) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const token = signJwt(
      { sub: username, role: 'admin' },
      config.jwtSecret,
      config.jwtExpiresInSeconds
    );
    return res.json({ token, tokenType: 'Bearer', expiresInSeconds: config.jwtExpiresInSeconds });
  });

  // --- Products ---------------------------------------------------------
  app.get('/api/products', (req, res) => {
    const rows = db.prepare('SELECT * FROM products ORDER BY id').all();
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        priceCents: r.price_cents,
        stock: r.stock,
      }))
    );
  });

  app.post('/api/products', adminOnly, (req, res) => {
    const { name, priceCents, stock } = req.body || {};
    if (!name || !Number.isInteger(priceCents) || priceCents < 0) {
      return res.status(400).json({ error: 'name and non-negative integer priceCents are required' });
    }
    const result = db
      .prepare('INSERT INTO products (name, price_cents, stock, created_at) VALUES (?, ?, ?, ?)')
      .run(name, priceCents, Number(stock) || 0, new Date().toISOString());
    const row = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(result.lastInsertRowid));
    return res.status(201).json({
      id: row.id, name: row.name, priceCents: row.price_cents, stock: row.stock,
    });
  });

  // --- Orders -----------------------------------------------------------
  app.post('/api/orders', async (req, res) => {
    try {
      const order = createOrder(db, req.body || {});
      // Awaited here so the demo admin page shows the sync result right
      // away; retries are short. (Payment webhook sync is fire-and-forget.)
      const sync = await pusher.pushOrderEvent('order.created', order);
      res.status(201).json({ order, crmSync: sync });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  // Order list with optional ?status=paid&q=alice filters (admin dashboard
  // search). Filtering happens in SQL with bound parameters.
  app.get('/api/orders', adminOnly, (req, res) => {
    res.json(listOrders(db, { status: req.query.status, q: req.query.q }));
  });

  // CSV export for spreadsheets/accounting. Registered BEFORE /:id so
  // "export.csv" is not mistaken for an order id.
  app.get('/api/orders/export.csv', adminOnly, (req, res) => {
    const csv = ordersToCsv(listOrders(db, { status: req.query.status, q: req.query.q }));
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="orders.csv"');
    res.send(csv);
  });

  // Queued customer notifications (email outbox; see src/notify.js).
  app.get('/api/notifications', adminOnly, (req, res) => {
    res.json(listNotifications(db));
  });

  app.get('/api/orders/:id', adminOnly, (req, res) => {
    const order = getOrder(db, Number(req.params.id));
    if (!order) return res.status(404).json({ error: 'Order not found' });
    return res.json(order);
  });

  app.patch('/api/orders/:id/status', adminOnly, async (req, res) => {
    try {
      const order = transitionOrder(db, Number(req.params.id), (req.body || {}).status);
      const sync = await pusher.pushOrderEvent(`order.${order.status}`, order);
      res.json({ order, crmSync: sync });
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        return res.status(409).json({ error: err.message });
      }
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

  // --- Sync log / mock CRM inbox ---------------------------------------
  app.get('/api/sync-log', adminOnly, (req, res) => {
    // ?status=failed gives the dead-letter list on its own.
    const rows = req.query.status
      ? db.prepare('SELECT * FROM sync_log WHERE status = ? ORDER BY id DESC LIMIT 100').all(req.query.status)
      : db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 100').all();
    res.json(
      rows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        orderId: r.order_id,
        type: r.type,
        status: r.status,
        attempts: r.attempts,
        lastError: r.last_error,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }))
    );
  });

  // Replay one dead letter (same eventId, receiver dedupes). See crm.js.
  app.post('/api/sync-log/:id/replay', adminOnly, async (req, res) => {
    if (typeof pusher.replaySync !== 'function') {
      return res.status(501).json({ error: 'Replay not supported by this pusher' });
    }
    const result = await pusher.replaySync(Number(req.params.id));
    return res.status(result.status).json(result.body);
  });

  app.get('/api/mock-crm/received', adminOnly, (req, res) => {
    const rows = db.prepare('SELECT * FROM crm_received ORDER BY received_at DESC LIMIT 100').all();
    res.json(
      rows.map((r) => ({
        eventId: r.event_id,
        type: r.type,
        payload: JSON.parse(r.payload_json),
        receivedAt: r.received_at,
      }))
    );
  });

  // --- Demo helper ------------------------------------------------------
  // Builds a correctly signed payment.succeeded event and runs it through
  // the real webhook pipeline, so the admin page can demonstrate payment
  // (and duplicate delivery) without a real payment provider.
  app.post('/api/demo/simulate-payment', adminOnly, (req, res) => {
    const { orderId, eventId, type, amountRefundedCents } = req.body || {};
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    const event = {
      id: eventId || `evt_demo_${crypto.randomUUID()}`,
      type: ['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(type) ? type : 'payment.succeeded',
      livemode: config.paymentMode === 'live',
      data: { orderId: Number(orderId), amountRefundedCents },
    };
    const rawBody = JSON.stringify(event);
    const signature = signPayload(rawBody, config.paymentWebhookSecret);
    const result = handlePaymentWebhook(db, config, rawBody, signature, null, async (event, order) => {
      if (order && event.type === 'payment.succeeded' && order.status === 'paid') {
        queueOrderNotification(db, order, `Order #${order.id} confirmed`,
          `Thanks ${order.customerName}, your payment was received.`);
        await pusher.pushOrderEvent('order.paid', order);
      }
      if (order && event.type === 'payment.refunded' && ['refunded', 'partially_refunded'].includes(order.status)) {
        await pusher.pushOrderEvent('order.refunded', order);
      }
    });
    res.status(result.status).json({ ...result.body, simulatedEventId: event.id });
  });

  // --- Admin page -------------------------------------------------------
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal error' });
  });

  return app;
}

module.exports = { createApp };
