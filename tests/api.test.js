'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { openDb, seedProducts } = require('../src/db');
const { createApp } = require('../src/app');
const { signPayload } = require('../src/webhook');

let server;
let base;
let config;
let pushedEvents;

before(async () => {
  config = loadConfig({ dbPath: ':memory:' });
  const db = openDb(':memory:');
  seedProducts(db);
  pushedEvents = [];
  const crmPusher = {
    pushOrderEvent: async (type, order) => {
      pushedEvents.push({ type, orderId: order.id });
      return { eventId: 'test-event', status: 'success', attempts: 1 };
    },
  };
  const app = createApp({ db, config, crmPusher });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function login() {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'demo1234' }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

test('health endpoint responds', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', mode: 'sandbox' });
});

test('admin endpoints reject missing and invalid tokens', async () => {
  const noToken = await fetch(`${base}/api/orders`);
  assert.equal(noToken.status, 401);

  const badToken = await fetch(`${base}/api/orders`, {
    headers: { authorization: 'Bearer not-a-real-token' },
  });
  assert.equal(badToken.status, 401);

  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);
});

test('full flow: create order -> signed webhook pays it -> duplicate ignored -> ship -> complete', async () => {
  const token = await login();
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const createRes = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      customerName: 'Alice Example',
      customerEmail: 'alice@example.com',
      items: [{ productId: 1, qty: 2 }],
    }),
  });
  assert.equal(createRes.status, 201);
  const { order } = await createRes.json();
  assert.equal(order.status, 'pending');
  assert.equal(order.totalCents, 8400); // price from DB: 2 x 4200

  // Invalid transition: cannot ship an unpaid order.
  const shipEarly = await fetch(`${base}/api/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ status: 'shipped' }),
  });
  assert.equal(shipEarly.status, 409);

  // Correctly signed payment webhook.
  const event = { id: 'evt_test_1', type: 'payment.succeeded', data: { orderId: order.id } };
  const rawBody = JSON.stringify(event);
  const signature = signPayload(rawBody, config.paymentWebhookSecret);
  const webhookRes = await fetch(`${base}/webhooks/payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: rawBody,
  });
  assert.equal(webhookRes.status, 200);
  const webhookBody = await webhookRes.json();
  assert.equal(webhookBody.duplicate, false);
  assert.equal(webhookBody.order.status, 'paid');

  // Same event delivered again (provider retry): acknowledged, no-op.
  const dupRes = await fetch(`${base}/webhooks/payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: rawBody,
  });
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).duplicate, true);

  // Valid transitions now succeed.
  for (const status of ['shipped', 'completed']) {
    const res = await fetch(`${base}/api/orders/${order.id}/status`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ status }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).order.status, status);
  }

  // Terminal state rejects further transitions.
  const cancelLate = await fetch(`${base}/api/orders/${order.id}/status`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ status: 'cancelled' }),
  });
  assert.equal(cancelLate.status, 409);

  // CRM received the lifecycle events.
  const types = pushedEvents.filter((e) => e.orderId === order.id).map((e) => e.type);
  assert.deepEqual(types, ['order.created', 'order.paid', 'order.shipped', 'order.completed']);
});

test('webhook with invalid signature is rejected and order stays pending', async () => {
  const createRes = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      customerName: 'Bob Example',
      customerEmail: 'bob@example.com',
      items: [{ productId: 2, qty: 1 }],
    }),
  });
  const { order } = await createRes.json();

  const rawBody = JSON.stringify({
    id: 'evt_forged',
    type: 'payment.succeeded',
    data: { orderId: order.id },
  });
  const forged = signPayload(rawBody, 'attacker-secret');
  const res = await fetch(`${base}/webhooks/payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': forged },
    body: rawBody,
  });
  assert.equal(res.status, 400);

  const token = await login();
  const check = await fetch(`${base}/api/orders/${order.id}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal((await check.json()).status, 'pending');
});

test('admin page is served as HTML', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Order API Demo/);
  assert.match(html, /Simulate payment/);
});
