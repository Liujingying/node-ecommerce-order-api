'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { createCrmPusher, handleCrmReceive, signCrmBody } = require('../src/crm');

function setup(overrides = {}) {
  const config = loadConfig({
    dbPath: ':memory:',
    crmUrl: 'http://crm.test/receive',
    crmRetryDelaysMs: [1, 1, 1],
    ...overrides,
  });
  const db = openDb(':memory:');
  return { config, db };
}

const order = { id: 7, status: 'paid', totalCents: 4200 };

test('CRM push succeeds after transient failures (retry with backoff)', async () => {
  const { config, db } = setup();
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    if (calls < 3) throw new Error('connection reset');
    return { ok: true, status: 200 };
  };
  const pusher = createCrmPusher({ db, config, fetchFn, sleepFn: async () => {} });
  const result = await pusher.pushOrderEvent('order.paid', order);
  assert.equal(result.status, 'success');
  assert.equal(result.attempts, 3);

  const log = db.prepare('SELECT * FROM sync_log').get();
  assert.equal(log.status, 'success');
  assert.equal(log.attempts, 3);
});

test('CRM push records failure after exhausting retries', async () => {
  const { config, db } = setup();
  const fetchFn = async () => ({ ok: false, status: 500 });
  const pusher = createCrmPusher({ db, config, fetchFn, sleepFn: async () => {} });
  const result = await pusher.pushOrderEvent('order.paid', order);
  assert.equal(result.status, 'failed');
  assert.equal(result.attempts, 4); // 1 initial + 3 retries

  const log = db.prepare('SELECT * FROM sync_log').get();
  assert.equal(log.status, 'failed');
  assert.match(log.last_error, /500/);
});

test('mock CRM receiver verifies signature and dedupes by eventId', () => {
  const { config, db } = setup();
  const event = { eventId: 'evt-crm-1', type: 'order.paid', order };
  const rawBody = JSON.stringify(event);
  const signature = signCrmBody(rawBody, config.crmSigningSecret);

  const first = handleCrmReceive(db, config, rawBody, signature);
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);

  // Retried delivery of the same event: acknowledged, not stored twice.
  const second = handleCrmReceive(db, config, rawBody, signature);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM crm_received').get();
  assert.equal(count, 1);

  // Forged signature is rejected.
  const forged = handleCrmReceive(db, config, rawBody, signCrmBody(rawBody, 'wrong'));
  assert.equal(forged.status, 400);
});
