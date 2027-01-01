'use strict';
/**
 * Customer notification stub (order confirmation email).
 *
 * Why this exists: "email the customer when payment succeeds" is one of the
 * most common small-store integration requests, and the classic bug is
 * sending it inline inside the webhook handler — a slow mail provider then
 * makes the payment provider time out and retry the webhook, which sends
 * the email again. The safe pattern, shown here, is an outbox: record the
 * message in the notifications table (status 'queued') as part of normal
 * processing, and let a separate worker actually deliver it. This demo
 * stops at the outbox so it runs with no mail provider or credentials;
 * swapping in SMTP/SES/SendGrid only changes the worker, not the triggers.
 */
function queueOrderNotification(db, order, subject, body) {
  const result = db.prepare(
    `INSERT INTO notifications (order_id, channel, recipient, subject, body, status, created_at)
     VALUES (?, 'email', ?, ?, ?, 'queued', ?)`
  ).run(order.id, order.customerEmail, subject, body, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

function listNotifications(db, limit = 100) {
  return db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?').all(limit)
    .map((r) => ({
      id: r.id, orderId: r.order_id, channel: r.channel, recipient: r.recipient,
      subject: r.subject, body: r.body, status: r.status, createdAt: r.created_at,
    }));
}

module.exports = { queueOrderNotification, listNotifications };
