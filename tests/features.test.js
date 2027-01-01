'use strict';
/**
 * Tests for the research-driven additions: order search/filter, CSV export,
 * payment.failed / payment.refunded / unknown event handling, out-of-order
 * events, and the notification outbox. Each maps to a demand or pitfall in
 * RESEARCH_NOTES.md.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { openDb, seedProducts } = require('../src/db');
const { createApp } = require('../src/app');
const { signPayload } = require('../src/webhook');

let server; let base; let config;
before(async () => {
  config = loadConfig({ dbPath: ':memory:' });
  const db = openDb(':memory:'); seedProducts(db);
  const crmPusher = { pushOrderEvent: async () => ({ eventId: 't', status: 'success', attempts: 1 }) };
  const app = createApp({ db, config, crmPusher });
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function login() {
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'demo1234' }) });
  return (await res.json()).token;
}
async function makeOrder(name, email) {
  const res = await fetch(`${base}/api/orders`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ customerName: name, customerEmail: email, items: [{ productId: 1, qty: 1 }] }) });
  return (await res.json()).order;
}
async function sendWebhook(event) {
  const raw = JSON.stringify(event);
  const res = await fetch(`${base}/webhooks/payment`, { method: 'POST',
    headers: { 'content-type': 'application/json',
      'stripe-signature': signPayload(raw, config.paymentWebhookSecret) }, body: raw });
  return { status: res.status, body: await res.json() };
}

test('order list filters by status and search text', async () => {
  const token = await login();
  const auth = { authorization: `Bearer ${token}` };
  await makeOrder('Bob Filter', 'bob@example.com');
  const byQ = await (await fetch(`${base}/api/orders?q=bob@example`, { headers: auth })).json();
  assert.equal(byQ.length, 1); assert.equal(byQ[0].customerName, 'Bob Filter');
  const byStatus = await (await fetch(`${base}/api/orders?status=pending`, { headers: auth })).json();
  assert.ok(byStatus.every((o) => o.status === 'pending'));
});

test('CSV export escapes commas and sets download headers', async () => {
  const token = await login();
  await makeOrder('Smith, John', 'smith@example.com');
  const res = await fetch(`${base}/api/orders/export.csv?q=smith`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const text = await res.text();
  assert.match(text, /^id,customer_name/);
  assert.match(text, /"Smith, John"/);
});

test('payment.failed keeps order payable; unknown types ack 200', async () => {
  const order = await makeOrder('Carol Fail', 'carol@example.com');
  const failed = await sendWebhook({ id: 'evt_fail_1', type: 'payment.failed', data: { orderId: order.id } });
  assert.equal(failed.status, 200); assert.equal(failed.body.order.status, 'pending');
  const unknown = await sendWebhook({ id: 'evt_unknown_1', type: 'payout.created', data: {} });
  assert.equal(unknown.status, 200); assert.match(unknown.body.note, /ignored/);
});

test('refund after payment moves to refunded; refund before payment is ignored', async () => {
  const a = await makeOrder('Dan Refund', 'dan@example.com');
  await sendWebhook({ id: 'evt_pay_a', type: 'payment.succeeded', data: { orderId: a.id } });
  const refunded = await sendWebhook({ id: 'evt_ref_a', type: 'payment.refunded', data: { orderId: a.id } });
  assert.equal(refunded.body.order.status, 'refunded');
  const b = await makeOrder('Eve Early', 'eve@example.com');
  const early = await sendWebhook({ id: 'evt_ref_b', type: 'payment.refunded', data: { orderId: b.id } });
  assert.equal(early.status, 200); assert.equal(early.body.order.status, 'pending');
});

test('paid order queues a confirmation notification', async () => {
  const token = await login();
  const order = await makeOrder('Fay Mail', 'fay@example.com');
  await sendWebhook({ id: 'evt_pay_fay', type: 'payment.succeeded', data: { orderId: order.id } });
  await new Promise((r) => setTimeout(r, 50)); // side effects run after ack
  const notes = await (await fetch(`${base}/api/notifications`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.ok(notes.some((n) => n.orderId === order.id && /confirmed/.test(n.subject)));
});
