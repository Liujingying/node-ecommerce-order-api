'use strict';
/**
 * Entry point: load config, open + seed the database, start Express.
 * Kept deliberately thin; all behaviour lives in src/app.js so tests can
 * build the same app against an in-memory database.
 */
const { loadConfig } = require('./config');
const { openDb, seedProducts } = require('./db');
const { createApp } = require('./app');

const config = loadConfig();
const db = openDb(config.dbPath);
seedProducts(db);

const app = createApp({ db, config });
// Bind loopback only: on a public VPS the reverse proxy (Caddy/Nginx) is the
// only intended entry point, so the app port must not be reachable directly
// from the internet, bypassing HTTPS and proxy rate limits.
app.listen(config.port, '127.0.0.1', () => {
  console.log(`Order API demo listening on http://127.0.0.1:${config.port}`);
  console.log(`Admin page:  http://127.0.0.1:${config.port}/`);
  // Never log the password: on a VPS this line lands in the systemd journal,
  // where it would outlive the demo and leak a real credential.
  console.log(`Admin user:  ${config.adminUsername} (password from ADMIN_PASSWORD)`);
});
