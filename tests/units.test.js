'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { signPayload, verifySignature } = require('../src/webhook');
const { canTransition } = require('../src/orders');
const { signJwt, verifyJwt } = require('../src/auth');

const SECRET = 'whsec_test';

test('valid webhook signature verifies', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded' });
  const header = signPayload(body, SECRET);
  assert.equal(verifySignature(body, header, SECRET), true);
});

test('tampered body fails verification', () => {
  const body = JSON.stringify({ id: 'evt_1', data: { orderId: 1 } });
  const header = signPayload(body, SECRET);
  const tampered = JSON.stringify({ id: 'evt_1', data: { orderId: 999 } });
  assert.equal(verifySignature(tampered, header, SECRET), false);
});

test('wrong secret and missing header fail verification', () => {
  const body = '{}';
  const header = signPayload(body, SECRET);
  assert.equal(verifySignature(body, header, 'other-secret'), false);
  assert.equal(verifySignature(body, undefined, SECRET), false);
  assert.equal(verifySignature(body, 'garbage', SECRET), false);
});

test('stale timestamp fails verification (replay protection)', () => {
  const body = '{}';
  const old = Math.floor(Date.now() / 1000) - 3600;
  const header = signPayload(body, SECRET, old);
  assert.equal(verifySignature(body, header, SECRET), false);
});

test('order state machine allows only legal transitions', () => {
  assert.equal(canTransition('pending', 'paid'), true);
  assert.equal(canTransition('pending', 'cancelled'), true);
  assert.equal(canTransition('pending', 'shipped'), false);
  assert.equal(canTransition('paid', 'shipped'), true);
  assert.equal(canTransition('shipped', 'completed'), true);
  assert.equal(canTransition('completed', 'cancelled'), false);
  assert.equal(canTransition('cancelled', 'paid'), false);
});

test('JWT round-trips and rejects tampering/expiry', () => {
  const token = signJwt({ sub: 'admin', role: 'admin' }, 'jwt-secret', 3600);
  assert.equal(verifyJwt(token, 'jwt-secret').role, 'admin');
  assert.throws(() => verifyJwt(token, 'wrong-secret'));
  const expired = signJwt({ sub: 'admin' }, 'jwt-secret', -10);
  assert.throws(() => verifyJwt(expired, 'jwt-secret'), /expired/);
});
