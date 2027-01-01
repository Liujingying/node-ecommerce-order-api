'use strict';
/**
 * Payment webhook receiver (Stripe-style scheme, sandbox secret).
 *
 * A webhook endpoint is a public URL anyone can POST to, so three defences
 * run in order: (1) HMAC signature over the RAW body proves the sender,
 * (2) a timestamp tolerance window limits replay of captured requests,
 * (3) an event-ID ledger makes duplicate deliveries harmless, because
 * providers deliver at-least-once and retry for days. Only then does the
 * order state machine move, and slow side effects (CRM, email) run after
 * the acknowledgement so the provider never times out waiting on us.
 */
const crypto = require('node:crypto');
const { getOrder, transitionOrder, applyRefund, InvalidTransitionError } = require('./orders');

// Payment webhook handling, modeled on Stripe's scheme:
//   header:  Stripe-Signature: t=<unix_ts>,v1=<hex hmac>
//   signed:  HMAC_SHA256(secret, "<t>.<raw request body>")
// The signature must be checked against the RAW body bytes, before any JSON
// parsing/re-serialization, or whitespace differences break verification.

function signPayload(rawBody, secret, timestampSeconds) {
  const t = timestampSeconds || Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${signature}`;
}

function verifySignature(rawBody, signatureHeader, secret, toleranceSeconds = 300) {
  if (!signatureHeader) return false;
  const parts = Object.fromEntries(
    String(signatureHeader)
      .split(',')
      .map((kv) => kv.split('=').map((s) => s.trim()))
  );
  const timestamp = Number(parts.t);
  const provided = parts.v1;
  if (!timestamp || !provided) return false;
  // Reject stale signatures to limit replay attacks.
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > toleranceSeconds) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest();
  const actual = Buffer.from(provided, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Processes one payment webhook delivery.
// Returns { status, body } so both the HTTP route and the demo simulator
// share exactly the same pipeline (signature -> idempotency -> state change).
function handlePaymentWebhook(db, config, rawBody, signatureHeader, onOrderPaid, onEvent) {
  if (!verifySignature(rawBody, signatureHeader, config.paymentWebhookSecret)) {
    return { status: 400, body: { error: 'Signature verification failed' } };
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'Invalid JSON body' } };
  }
  if (!event.id || !event.type) {
    return { status: 400, body: { error: 'Event id and type are required' } };
  }
  // Test/live guard: providers keep test and live data (and secrets)
  // separate, but a misconfigured endpoint can still receive test events
  // in production. If the event declares its mode and it disagrees with
  // this deployment's mode, reject loudly instead of marking a real order
  // paid with test money. Not recorded in the ledger: it was never ours.
  if (typeof event.livemode === 'boolean') {
    const expectedLive = config.paymentMode === 'live';
    if (event.livemode !== expectedLive) {
      return { status: 400, body: { error: `Event mode mismatch: deployment is ${config.paymentMode}` } };
    }
  }

  // Idempotency: payment providers retry deliveries, so the same event ID
  // can arrive more than once. The processed_events primary key turns the
  // second delivery into a harmless no-op instead of a double charge/state
  // change. We record first, then act, inside one transaction.
  const already = db
    .prepare('SELECT event_id FROM processed_events WHERE event_id = ?')
    .get(event.id);
  if (already) {
    return { status: 200, body: { received: true, duplicate: true, eventId: event.id } };
  }

  const orderId = event.data && event.data.orderId;
  db.exec('BEGIN');
  try {
    db.prepare(
      'INSERT INTO processed_events (event_id, type, order_id, processed_at) VALUES (?, ?, ?, ?)'
    ).run(event.id, event.type, orderId || null, new Date().toISOString());

    let order = null;
    let note = null;
    // Event-type handling. Providers send more types than you subscribe to
    // over time, and events can arrive OUT OF ORDER (a refund notice can
    // beat the payment notice). Two rules keep this safe:
    //  1. Unknown/irrelevant types are acknowledged with 200, never thrown
    //     on — a 500 tells the provider to retry an event you will never
    //     handle, creating an endless retry loop.
    //  2. State only ever moves forward through the state machine. An
    //     event that does not apply to the order's current state (payment
    //     for a cancelled order, refund for a still-pending order) is
    //     recorded in the ledger and acknowledged, not forced.
    if (orderId && ['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(event.type)) {
      order = getOrder(db, orderId);
      if (!order) {
        db.exec('ROLLBACK');
        return { status: 404, body: { error: `Order ${orderId} not found` } };
      }
      if (event.type === 'payment.succeeded') {
        if (order.status === 'pending') order = transitionOrder(db, orderId, 'paid');
        else note = `payment.succeeded ignored for order in state ${order.status}`;
      } else if (event.type === 'payment.failed') {
        // A failed attempt does not cancel the order: the customer may
        // retry with another card. Record and acknowledge only.
        note = 'payment.failed recorded; order stays payable';
      } else if (event.type === 'payment.refunded') {
        if (['paid', 'shipped', 'partially_refunded'].includes(order.status)) {
          // amountRefundedCents is the provider's CUMULATIVE total (see
          // applyRefund): partial refunds land in partially_refunded
          // instead of wrongly closing the whole order.
          order = applyRefund(db, order, event.data.amountRefundedCents);
          note = `refunded ${order.refundedCents} of ${order.totalCents} cents`;
        } else note = `payment.refunded ignored for order in state ${order.status}`;
      }
    } else {
      note = `event type ${event.type} acknowledged and ignored`;
    }
    db.exec('COMMIT');

    if (typeof onEvent === 'function') {
      // Side effects that must not slow the acknowledgement (CRM sync,
      // confirmation email) run after commit, fire-and-forget.
      Promise.resolve(onEvent(event, order)).catch(() => {});
    } else if (order && order.status === 'paid' && typeof onOrderPaid === 'function') {
      // Fire-and-forget: CRM sync has its own retry + log, and a slow CRM
      // must never make the payment provider time out and retry.
      Promise.resolve(onOrderPaid(order)).catch(() => {});
    }
    return {
      status: 200,
      body: { received: true, duplicate: false, eventId: event.id, order, note },
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    if (err instanceof InvalidTransitionError) {
      return { status: 409, body: { error: err.message } };
    }
    throw err;
  }
}

module.exports = { signPayload, verifySignature, handlePaymentWebhook };
