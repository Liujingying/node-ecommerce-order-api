'use strict';
/**
 * Storage: Node's built-in node:sqlite (real SQL + transactions, zero
 * native dependencies). Tables: products, orders, processed_events
 * (webhook idempotency ledger), sync_log (CRM delivery audit),
 * notifications (email outbox), crm_received (mock CRM inbox).
 * Swapping to PostgreSQL/MySQL for multi-instance production touches this
 * file and the queries, not the business rules.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Storage choice: Node's built-in node:sqlite (Node >= 22.5). It gives real
// SQL + transactions with zero native dependencies to compile, which keeps
// `npm install` trivial. For a production multi-instance deployment this
// layer is the one file to swap for PostgreSQL/MySQL.

function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      items_json TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      refunded_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Idempotency ledger: one row per payment webhook event ever processed.
    -- The PRIMARY KEY is what makes duplicate deliveries harmless.
    CREATE TABLE IF NOT EXISTS processed_events (
      event_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      order_id INTEGER,
      processed_at TEXT NOT NULL
    );
    -- Outbound CRM sync attempts, one row per event pushed.
    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      order_id INTEGER,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Customer/admin notifications (email stub): one row per message that
    -- would be sent, so the demo shows the trigger points without needing
    -- a real mail provider. In production this table is the outbox a mail
    -- worker drains; writing it in the same flow means a paid order never
    -- silently misses its confirmation email.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      channel TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT NOT NULL
    );
    -- Mock CRM inbox: dedupes inbound events by event_id, like a real CRM
    -- integration endpoint should.
    CREATE TABLE IF NOT EXISTS crm_received (
      event_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
  `);
  // Migrations for databases created by earlier demo versions. CREATE TABLE
  // IF NOT EXISTS never adds columns, and silently missing a column is how
  // a deploy breaks only when the first refund/replay arrives.
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name);
  if (!cols('orders').includes('refunded_cents')) {
    db.exec('ALTER TABLE orders ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols('sync_log').includes('payload_json')) {
    db.exec('ALTER TABLE sync_log ADD COLUMN payload_json TEXT');
  }
  return db;
}

function seedProducts(db) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM products').get();
  if (count > 0) return;
  const insert = db.prepare(
    'INSERT INTO products (name, price_cents, stock, created_at) VALUES (?, ?, ?, ?)'
  );
  const now = new Date().toISOString();
  insert.run('Ceramic Pour-Over Set', 4200, 25, now);
  insert.run('Organic Coffee Beans 1kg', 2850, 120, now);
  insert.run('Insulated Travel Mug', 1999, 80, now);
}

module.exports = { openDb, seedProducts };
