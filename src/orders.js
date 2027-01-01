'use strict';
/**
 * Order domain logic: creation, pricing, state machine, listing, CSV export.
 *
 * Two rules protect the store's money here: prices are always read from the
 * database (a client-supplied price is never trusted), and status changes
 * must follow the TRANSITIONS table (an unpaid order cannot ship, a
 * completed order cannot be cancelled). Both rules live in this one module
 * so the API, webhook handler, and admin page cannot drift apart.
 */

// Order state machine. Only the transitions listed here are legal; anything
// else (e.g. pending -> shipped, completed -> paid) is rejected. Keeping
// this in one place means the API, the webhook handler, and the admin page
// all enforce exactly the same rules.
const TRANSITIONS = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled', 'partially_refunded', 'refunded'],
  shipped: ['completed', 'partially_refunded', 'refunded'],
  // A partial refund does not end the order: it can still ship/complete,
  // and a later refund can take it to fully refunded.
  partially_refunded: ['shipped', 'completed', 'refunded'],
  refunded: [],
  completed: [],
  cancelled: [],
};

function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

class InvalidTransitionError extends Error {
  constructor(from, to) {
    super(`Invalid order status transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

function rowToOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    items: JSON.parse(row.items_json),
    totalCents: row.total_cents,
    refundedCents: row.refunded_cents || 0,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getOrder(db, id) {
  return rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
}

function createOrder(db, { customerName, customerEmail, items }) {
  if (!customerName || !customerEmail) {
    throw Object.assign(new Error('customerName and customerEmail are required'), { status: 400 });
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw Object.assign(new Error('items must be a non-empty array'), { status: 400 });
  }
  const lineItems = [];
  let totalCents = 0;
  for (const item of items) {
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.productId);
    if (!product) {
      throw Object.assign(new Error(`Product ${item.productId} not found`), { status: 400 });
    }
    const qty = Number(item.qty);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(new Error('qty must be a positive integer'), { status: 400 });
    }
    // Price is always taken from the database, never trusted from the client.
    lineItems.push({
      productId: product.id,
      name: product.name,
      unitPriceCents: product.price_cents,
      qty,
    });
    totalCents += product.price_cents * qty;
  }
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO orders (customer_name, customer_email, items_json, total_cents, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(customerName, customerEmail, JSON.stringify(lineItems), totalCents, now, now);
  return getOrder(db, Number(result.lastInsertRowid));
}

// Moves an order to a new status, enforcing the state machine.
// Returns the updated order, or throws InvalidTransitionError.
function transitionOrder(db, id, to) {
  const order = getOrder(db, id);
  if (!order) {
    throw Object.assign(new Error(`Order ${id} not found`), { status: 404 });
  }
  if (!canTransition(order.status, to)) {
    throw new InvalidTransitionError(order.status, to);
  }
  db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(
    to,
    new Date().toISOString(),
    id
  );
  return getOrder(db, id);
}

// Lists orders for the admin dashboard. Store owners routinely ask to find
// orders by status or by customer (name/email) instead of scrolling a full
// list, so both filters are supported and combined with AND. Values are
// always bound as SQL parameters, never string-interpolated, so a search
// term cannot break out of the query (SQL injection).
function listOrders(db, { status, q } = {}) {
  const clauses = [];
  const params = [];
  if (status) { clauses.push('status = ?'); params.push(status); }
  if (q) {
    clauses.push('(customer_name LIKE ? OR customer_email LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM orders ${where} ORDER BY id DESC`).all(...params).map(rowToOrder);
}

// Renders orders as CSV for spreadsheet/accounting import — a very common
// small-store request ("export orders to Excel/Sheets"). Fields containing
// commas, quotes, or newlines are quoted and inner quotes doubled, per
// RFC 4180; skipping this is how a customer named "Smith, John" corrupts
// every column after it.
function ordersToCsv(orders) {
  const esc = (v) => {
    const text = String(v ?? '');
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const header = 'id,customer_name,customer_email,status,total_cents,refunded_cents,items,created_at,updated_at';
  const lines = orders.map((o) => [
    o.id, o.customerName, o.customerEmail, o.status, o.totalCents, o.refundedCents,
    o.items.map((i) => `${i.name} x${i.qty}`).join('; '), o.createdAt, o.updatedAt,
  ].map(esc).join(','));
  return [header, ...lines].join('\n') + '\n';
}

// Applies a refund using the provider's CUMULATIVE refunded total.
// Why cumulative + max(): providers report amount_refunded as a running
// total across every refund on a charge, not a per-event delta. Adding
// event amounts together double-counts when a partial refund is followed
// by a full one (or a duplicate arrives under a new event ID). Taking the
// maximum cumulative value seen makes duplicates and out-of-order refund
// events harmless, and partial vs full is decided by comparing against
// the order total -- a partially refunded charge still reports
// refunded=false at the provider, which is exactly how partial refunds
// get missed by naive handlers.
function applyRefund(db, order, cumulativeRefundedCents) {
  const cumulative = cumulativeRefundedCents == null
    ? order.totalCents // no amount in event = full refund (legacy/demo)
    : Math.min(Math.max(0, Math.floor(cumulativeRefundedCents)), order.totalCents);
  const refundedCents = Math.max(order.refundedCents || 0, cumulative);
  const target = refundedCents >= order.totalCents ? 'refunded' : 'partially_refunded';
  db.prepare('UPDATE orders SET refunded_cents = ?, updated_at = ? WHERE id = ?')
    .run(refundedCents, new Date().toISOString(), order.id);
  const fresh = getOrder(db, order.id);
  if (fresh.status === target) return fresh;
  return transitionOrder(db, order.id, target);
}

module.exports = {
  applyRefund,
  listOrders,
  ordersToCsv,
  TRANSITIONS,
  canTransition,
  InvalidTransitionError,
  rowToOrder,
  getOrder,
  createOrder,
  transitionOrder,
};
