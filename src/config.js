'use strict';
/**
 * Central configuration. Every value has a demo default so the project runs
 * with zero setup; real deployments override secrets/URLs via environment
 * variables (see .env.example). Demo defaults must never reach production.
 */
const path = require('node:path');

// Central config. Every value has a demo default so the project runs with
// zero setup; real deployments override via environment variables.
function loadConfig(overrides = {}) {
  const port = Number(process.env.PORT || 3000);
  return {
    port,
    adminUsername: process.env.ADMIN_USERNAME || 'admin',
    adminPassword: process.env.ADMIN_PASSWORD || 'demo1234',
    jwtSecret: process.env.JWT_SECRET || 'demo-jwt-secret-change-me',
    jwtExpiresInSeconds: 60 * 60,
    paymentWebhookSecret:
      process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_demo_local_test_secret',
    crmSigningSecret: process.env.CRM_SIGNING_SECRET || 'crm_demo_signing_secret',
    crmUrl: process.env.CRM_URL || `http://127.0.0.1:${port}/mock-crm/receive`,
    dbPath:
      process.env.DB_PATH ||
      path.join(__dirname, '..', 'data', 'app.db'),
    crmRetryDelaysMs: [100, 300, 900],
    // Test/live separation is a classic production accident: a test-mode
    // event (or secret) reaching the live endpoint marks real orders paid.
    // The webhook handler rejects events whose livemode flag disagrees.
    paymentMode: process.env.PAYMENT_MODE || 'sandbox', // 'sandbox' | 'live'
    ...overrides,
  };
}

module.exports = { loadConfig };
