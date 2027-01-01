'use strict';
/**
 * Outbound order-event sync to a CRM, plus the mock CRM receiver.
 *
 * The receiver will sometimes be down or slow, so delivery is: sign the
 * payload (receiver can verify it really came from us), attach a unique
 * eventId (receiver dedupes retries), retry with backoff, and write every
 * outcome to sync_log so failures are visible and re-pushable instead of
 * silently lost. This mirrors how Svix/Stripe-style delivery works, scaled
 * down to one process (see RESEARCH_NOTES.md).
 */
const crypto = require('node:crypto');

// Outbound order-event sync to a CRM (mock receiver included in this app).
// Each event is signed, carries a unique eventId for receiver-side dedupe,
// and is retried with backoff. Every outcome lands in sync_log so an admin
// can see exactly what was delivered, retried, or failed.

function signCrmBody(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function verifyCrmSignature(rawBody, signatureHex, secret) {
  if (!signatureHex) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(String(signatureHex), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Creates a pusher. fetchFn/sleepFn are injectable for tests.
function createCrmPusher({ db, config, fetchFn = fetch, sleepFn = sleep }) {
  async function pushOrderEvent(type, order) {
    const event = {
      eventId: crypto.randomUUID(),
      type,
      occurredAt: new Date().toISOString(),
      order,
    };
    const rawBody = JSON.stringify(event);
    const now = new Date().toISOString();
    // The payload is stored with the log row: a failed delivery becomes a
    // dead letter that can be replayed exactly as sent, instead of a log
    // line nobody can act on. Failures nobody can see or replay are the
    // top complaint about order sync (orders silently missing in CRM).
    const logRow = db
      .prepare(
        `INSERT INTO sync_log (event_id, order_id, type, status, attempts, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`
      )
      .run(event.eventId, order.id, type, rawBody, now, now);
    const logId = Number(logRow.lastInsertRowid);

    const maxAttempts = config.crmRetryDelaysMs.length + 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await fetchFn(config.crmUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-crm-signature': signCrmBody(rawBody, config.crmSigningSecret),
          },
          body: rawBody,
        });
        if (!res.ok) throw new Error(`CRM responded ${res.status}`);
        db.prepare(
          "UPDATE sync_log SET status = 'success', attempts = ?, last_error = NULL, updated_at = ? WHERE id = ?"
        ).run(attempt, new Date().toISOString(), logId);
        return { eventId: event.eventId, status: 'success', attempts: attempt };
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          await sleepFn(config.crmRetryDelaysMs[attempt - 1]);
        }
      }
    }
    db.prepare(
      "UPDATE sync_log SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?"
    ).run(maxAttempts, String(lastError && lastError.message), new Date().toISOString(), logId);
    return { eventId: event.eventId, status: 'failed', attempts: maxAttempts };
  }

  // Dead-letter replay: re-deliver a failed sync_log row with its ORIGINAL
  // eventId and payload. Reusing the eventId is the safety property -- if
  // the first attempt actually reached the CRM but the response was lost,
  // the receiver dedupes the replay instead of creating a second record.
  // Only 'failed' rows replay; replaying a success would be a duplicate
  // the operator did not ask for.
  async function replaySync(logId) {
    const row = db.prepare('SELECT * FROM sync_log WHERE id = ?').get(logId);
    if (!row) return { status: 404, body: { error: 'Sync log entry not found' } };
    if (row.status !== 'failed') {
      return { status: 409, body: { error: `Only failed deliveries can be replayed (this one is ${row.status})` } };
    }
    if (!row.payload_json) {
      return { status: 409, body: { error: 'No stored payload for this entry (created before replay support)' } };
    }
    const rawBody = row.payload_json;
    const maxAttempts = config.crmRetryDelaysMs.length + 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await fetchFn(config.crmUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-crm-signature': signCrmBody(rawBody, config.crmSigningSecret),
          },
          body: rawBody,
        });
        if (!res.ok) throw new Error(`CRM responded ${res.status}`);
        db.prepare(
          "UPDATE sync_log SET status = 'success', attempts = attempts + ?, last_error = NULL, updated_at = ? WHERE id = ?"
        ).run(attempt, new Date().toISOString(), logId);
        return { status: 200, body: { replayed: true, eventId: row.event_id, syncStatus: 'success' } };
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) await sleepFn(config.crmRetryDelaysMs[attempt - 1]);
      }
    }
    db.prepare(
      "UPDATE sync_log SET attempts = attempts + ?, last_error = ?, updated_at = ? WHERE id = ?"
    ).run(maxAttempts, String(lastError && lastError.message), new Date().toISOString(), logId);
    return { status: 502, body: { replayed: true, eventId: row.event_id, syncStatus: 'failed', error: String(lastError && lastError.message) } };
  }

  return { pushOrderEvent, replaySync };
}

// Receiver side (the mock CRM). Verifies the signature, then dedupes by
// eventId: a retried delivery of the same event is acknowledged, not
// stored twice. Returns { status, body }.
function handleCrmReceive(db, config, rawBody, signatureHex) {
  if (!verifyCrmSignature(rawBody, signatureHex, config.crmSigningSecret)) {
    return { status: 400, body: { error: 'Invalid CRM signature' } };
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'Invalid JSON body' } };
  }
  if (!event.eventId || !event.type) {
    return { status: 400, body: { error: 'eventId and type are required' } };
  }
  const existing = db
    .prepare('SELECT event_id FROM crm_received WHERE event_id = ?')
    .get(event.eventId);
  if (existing) {
    return { status: 200, body: { received: true, duplicate: true, eventId: event.eventId } };
  }
  db.prepare(
    'INSERT INTO crm_received (event_id, type, payload_json, received_at) VALUES (?, ?, ?, ?)'
  ).run(event.eventId, event.type, rawBody, new Date().toISOString());
  return { status: 200, body: { received: true, duplicate: false, eventId: event.eventId } };
}

module.exports = { signCrmBody, verifyCrmSignature, createCrmPusher, handleCrmReceive };
