'use strict';
/**
 * Tests for the expanded-source pain points (RESEARCH_NOTES.md, section
 * "Expanded sources"): partial refunds with cumulative amounts, test/live
 * mode mismatch, dead-letter replay, operator status, reconciliation.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { openDb, seedProducts } = require('../src/db');
const { createApp } = require('../src/app');
const { signPayload } = require('../src/webhook');
const { createCrmPusher } = require('../src/crm');

let server; let base; let config; let db; let crmDown = false;
before(async () => {
  config = loadConfig({ dbPath: ':memory:', crmRetryDelaysMs: [1, 1] });
  db = openDb(':memory:'); seedProducts(db);
  // Real pusher, but the "CRM" is a switchable stub so tests can force a
  // dead letter and then replay it after "recovery".
  const pusher = createCrmPusher({
    db, config, sleepFn: async () => {},
    fetchFn: async () => (crmDown ? { ok: false, status: 503 } : { ok: true, status: 200 }),
  });
  const app = createApp({ db, config, crmPusher: pusher });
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
async function makeOrder() {
  const res = await fetch(`${base}/api/orders`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ customerName: 'Pat', customerEmail: 'pat@example.com', items: [{ productId: 1, qty: 2 }] }) });
  return (await res.json()).order; // total 8400 cents
}
async function sendWebhook(event) {
  const raw = JSON.stringify(event);
  const res = await fetch(`${base}/webhooks/payment`, { method: 'POST',
    headers: { 'content-type': 'application/json',
      'stripe-signature': signPayload(raw, config.paymentWebhookSecret) }, body: raw });
  return { status: res.status, body: await res.json() };
}

test('partial refund: cumulative amount, order stays open, full refund closes', async () => {
  const order = await makeOrder();
  await sendWebhook({ id: 'evt_pp_pay', type: 'payment.succeeded', livemode: false, data: { orderId: order.id } });
  const partial = await sendWebhook({ id: 'evt_pp_r1', type: 'payment.refunded', livemode: false,
    data: { orderId: order.id, amountRefundedCents: 2000 } });
  assert.equal(partial.body.order.status, 'partially_refunded');
  assert.equal(partial.body.order.refundedCents, 2000);
  // Same cumulative total under a NEW event id must not double-count.
  const again = await sendWebhook({ id: 'evt_pp_r2', type: 'payment.refunded', livemode: false,
    data: { orderId: order.id, amountRefundedCents: 2000 } });
  assert.equal(again.body.order.refundedCents, 2000);
  const full = await sendWebhook({ id: 'evt_pp_r3', type: 'payment.refunded', livemode: false,
    data: { orderId: order.id, amountRefundedCents: 8400 } });
  assert.equal(full.body.order.status, 'refunded');
  assert.equal(full.body.order.refundedCents, 8400);
});

test('test/live mode mismatch is rejected, order untouched', async () => {
  const order = await makeOrder();
  const res = await sendWebhook({ id: 'evt_pp_live', type: 'payment.succeeded', livemode: true, data: { orderId: order.id } });
  assert.equal(res.status, 400);
  const token = await login();
  const check = await fetch(`${base}/api/orders/${order.id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await check.json()).status, 'pending');
});

test('dead letter: failed sync is visible, replayable once CRM recovers', async () => {
  crmDown = true;
  const order = await makeOrder(); // order.created sync fails -> dead letter
  crmDown = false;
  const token = await login();
  const auth = { authorization: `Bearer ${token}` };
  const dead = await (await fetch(`${base}/api/sync-log?status=failed`, { headers: auth })).json();
  const entry = dead.find((d) => d.orderId === order.id);
  assert.ok(entry, 'failed sync listed as dead letter');
  const replay = await fetch(`${base}/api/sync-log/${entry.id}/replay`, { method: 'POST', headers: auth });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).syncStatus, 'success');
  // Replaying a success is refused (would be an unrequested duplicate).
  const again = await fetch(`${base}/api/sync-log/${entry.id}/replay`, { method: 'POST', headers: auth });
  assert.equal(again.status, 409);
});

test('status and reconciliation expose sync gaps', async () => {
  const token = await login();
  const auth = { authorization: `Bearer ${token}` };
  const status = await (await fetch(`${base}/api/status`, { headers: auth })).json();
  assert.equal(status.mode, 'sandbox');
  assert.ok(status.processedEvents >= 3);
  const recon = await (await fetch(`${base}/api/reconciliation`, { headers: auth })).json();
  assert.ok(Array.isArray(recon.paidOrdersMissingCrmSync));
  assert.ok(Array.isArray(recon.deadLetters));
});
