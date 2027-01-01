# Research notes — why this demo is built the way it is

Date: 2026-12-26. Method: web research across three reference directions —
(1) real Upwork demand, (2) popular webhook/API pitfalls (Stack Overflow
topics as surfaced through search and corroborating guides; direct SO vote
counts were not visible in search results and are marked unverified),
(3) popular GitHub projects in this space. Prior in-site Upwork counts come
from `portfolio-github-plan.md` (2026-12-26 guest research).

## 1. Real Upwork demand (feature points clients actually ask for)

Prior in-site counts: Node/Express backend narrow query ≈182 jobs;
Stripe+webhook ≈136; Shopify integration ≈60; WooCommerce technical ≈280;
typical fixed budgets $100–500, Intermediate level.

Fresh examples (Upwork Project Catalog listings, crawled within days of
2026-12-26; these are freelancer service listings, which mirror what buyers
purchase — treat as demand-shaped evidence, not job posts):

- "Stripe Checkout and a verified webhook added to your Node.js app"
  ($150–650): signature check, **record processed events and ignore
  repeats**, tests, test-mode delivery, client adds live keys.
  https://www.upwork.com/services/product/development-it-stripe-checkout-and-a-verified-webhook-added-to-your-node-js-app-2126030651499192627
- "Stripe Checkout and webhook integration for Node.js apps" ($100–350):
  Checkout session, success/cancel redirects, **webhook signature
  verification, idempotent event handling, payment-status updates**.
  https://www.upwork.com/services/product/development-it-stripe-checkout-and-secure-payment-webhooks-for-your-node-js-app-2085060048230289922
- "Stripe payment integration with webhooks and complete error handling"
  ($70–299): strict signature verification, **success/failure/cancellation/
  refund state handling**, idempotency keys, end-to-end tests.
  https://www.upwork.com/services/product/development-it-stripe-payment-integration-with-webhooks-and-complete-error-handling-2059946419662364320
- "Custom API integration that syncs your store with your CRM or ERP"
  ($450–2,400): Woo/Shopify → CRM/ERP, orders out / stock+tracking back,
  **scheduled CSV/XML/JSON exports, webhooks with a small dashboard of what
  ran, every sync logged, automatic retries, alerts**.
  https://www.upwork.com/services/product/development-it-a-custom-api-integration-that-syncs-your-store-with-your-crm-or-erp-2129513152075497290
- "Shopify webhook integration with Node.js" ($130–400): HMAC verification,
  event routing, **retry logic, error handling, monitoring dashboard**,
  order export.
  https://www.upwork.com/services/product/development-it-a-custom-shopify-webhook-integration-with-node-js-and-automate-your-order-2062481659180687400
- "Shopify or API webhook integration built, fixed and tested" ($120–900):
  fixing webhooks that are **silently failing, creating duplicate orders, or
  dropping events**; explicit order state machine, retries, idempotency,
  one dashboard.
  https://www.upwork.com/services/product/development-it-shopify-or-api-webhook-integration-built-fixed-and-tested-2109746395429764818

In scope for Jerry: Node backend/API, payment webhook, order/CRM sync,
admin dashboard, CSV export, email notification trigger, search/filter.
Out of scope: React/Next frontends, subscriptions/billing portals, Stripe
Connect, AI features, enterprise microservices.

## 2. Popular pitfalls (Stack Overflow topics + corroborating sources)

SO pages themselves did not surface with vote/view counts in search, so
popularity signals below are qualitative (the same questions recur across
many guides); exact SO vote counts: **unverified**.

- **P1. "No signatures found matching the expected signature"** — caused by
  `express.json()` parsing the body before verification; re-serialized JSON
  differs byte-for-byte from what was signed. Fix: `express.raw()` on the
  webhook route, registered before the JSON parser.
  https://kamol.dev/blog/stripe-webhook-signature-verification-express/
  https://stripe-experts.com/blog/stripe-webhooks-express-raw-body
- **P2. Same event processed twice** — providers deliver at-least-once and
  retry for up to ~3 days (Stripe live mode); slow handlers and manual
  resends create duplicates. Fix: event-ID ledger with a unique constraint,
  written in the same transaction as the side effect; duplicates still get
  HTTP 200 so retries stop.
  https://dev.to/libme/stripe-webhook-handler-processes-the-same-event-twice-idempotency-with-a-postgres-unique-constraint-4cg6
  https://shipvibed.com/guides/stripe-webhook-duplicate-events-idempotency/
- **P3. Slow handler → provider timeout → retry storm** — senders wait only
  seconds (Shopify ~5s, GitHub ~10s, Svix ~15s). Fix: verify → store →
  dedupe → return 2xx fast; do CRM/email work asynchronously after ack.
  https://dev.to/delayrun/return-200-fast-why-your-webhook-handler-should-do-almost-nothing-2c1o
  https://www.svix.io/resources/guides/how-to-fan-out-webhooks/
- **P4. Events arrive out of order** — refund/update can precede
  create/payment; `created` timestamps can tie. Fix: state machine that
  only moves forward; inapplicable events are recorded and acknowledged,
  never forced; never sort by `created` to decide order.
  https://ryspark.com/blog/webhook-reliability-idempotency-retries-replay/
  https://koltrix.com/blog/webhook-consumer-retries-ordering
- **P5. Throwing on unknown event types** — a 500 on an event you don't
  handle makes the provider retry it forever. Fix: log/ack unknown types
  with 200.
  https://skillhammer.com/guides/stripe-webhook-retries-duplicate-events/
- **P6. Replay / stale signatures & timing attacks** — enforce the
  timestamp tolerance (Stripe default 300s; never disable it) and compare
  signatures in constant time.
  https://dev.to/hamichidev/stripe-signature-verification-fails-in-production-the-raw-body-problem-3o23
- **P7. Trusting client-supplied prices / unescaped CSV** — classic store
  bugs: price tampering from the browser, and CSV columns corrupted by
  commas/quotes in names. Fix: price from DB only; RFC 4180 quoting.

## 3. Popular GitHub projects (patterns to mirror, scaled down)

- **expressjs/express** (~69.8k stars, Dec 2026 snapshots): the default Node
  HTTP framework; middleware ordering is the mechanism behind pitfall P1.
  https://github.com/expressjs/express
- **stripe/stripe-node** + **stripe-samples** (checkout-one-time-payments,
  accept-a-payment): official pattern — raw body into
  `stripe.webhooks.constructEvent()`, 400 on verification failure, 200 ack,
  test-mode first, `.env` secrets.
  https://github.com/stripe/stripe-node/tree/v8.39.2
- **medusajs/medusa** (~37.9k stars): headless commerce with Store/Admin
  APIs, modular products/orders/payments, admin dashboard — validates the
  "order API + admin" shape; far heavier than a small-store integration.
  https://github.com/medusajs/medusa
- **Svix / Standard Webhooks**: signed deliveries (`webhook-id`,
  `webhook-timestamp`, `webhook-signature`), stable event ID across
  retries, exponential-backoff schedule (immediate, 5s, 5m, 30m, 2h, 5h,
  10h, 10h), delivery logs, auto-disable dead endpoints.
  https://hookdeck.com/webhooks/platforms/best-open-source-webhook-tools
  https://dev.to/shannonllc/designing-webhook-retries-schedules-jitter-idempotency-and-auto-disabling-endpoints-33k5
- **taskforcesh/bullmq** (~9.4k stars, Sep 2026 snapshot): Redis job queue
  with attempts + exponential backoff — the production upgrade path for
  this demo's in-process retry.

## Mapping: reference point → demo behaviour → where

| Reference | Demo does | Code |
|---|---|---|
| Upwork: verified webhook, ignore repeats | HMAC verify + event ledger, duplicate → 200 no-op | `src/webhook.js`, `processed_events` |
| Upwork: success/failure/refund states | `payment.succeeded/failed/refunded` handled; refunded state | `src/webhook.js`, `src/orders.js` |
| Upwork: store→CRM sync, logged, retries | Signed push, backoff retry, `sync_log`, dashboard view | `src/crm.js`, `public/admin.html` |
| Upwork: CSV exports | `GET /api/orders/export.csv` with RFC 4180 escaping | `src/orders.js`, `src/app.js` |
| Upwork: admin dashboard/search | Admin page + `?status=&q=` order filter | `src/app.js`, `public/admin.html` |
| Upwork: alerts/email on payment | Notification outbox queued after ack | `src/notify.js`, `notifications` |
| P1 raw body | `express.raw()` route before `express.json()` | `src/app.js` header comment |
| P2 duplicates | Ledger PK + same-transaction state change | `src/webhook.js`, `src/db.js` |
| P3 fast ack | Side effects after commit, fire-and-forget | `src/app.js` webhook route |
| P4 out-of-order | Forward-only state machine; inapplicable events acked | `src/webhook.js`, `src/orders.js` |
| P5 unknown types | Ack 200 with note, never throw | `src/webhook.js` |
| P6 replay/timing | 300s tolerance, `timingSafeEqual` | `src/webhook.js`, `src/auth.js` |
| P7 price/CSV safety | DB price only; CSV quoting | `src/orders.js` |
| stripe-samples pattern | `t=,v1=` scheme, 400/200 semantics, test secret | `src/webhook.js` |
| Svix pattern | Stable eventId, signed payloads, delivery log | `src/crm.js` |
| BullMQ path | Documented upgrade; event format unchanged | README limitations |

Unverified: exact Stack Overflow vote/view counts; Upwork listing prices
are seller-set tiers, not proof of transaction volume.

## Expanded sources (2026-12-26, Jerry's widened brief)

Beyond Upwork/SO/GitHub: Reddit-style community complaints, Stripe and
Shopify official developer guidance, WooCommerce production behaviour, and
ERP/CRM sync operations writing. Reddit threads themselves were not
directly retrievable in search (site:reddit.com returned nothing);
community pain below is sourced from developer write-ups quoting official
docs -- marked accordingly. Unverified: Reddit thread specifics.

### Pain points found (吐槽点)

1. **Duplicate orders/emails/credits from webhook retries.** Stripe and
   Shopify both document at-least-once delivery; a slow handler that
   succeeds but answers late gets the event again. Two separate Event
   objects can even describe the same change under different IDs.
   https://docs.stripe.com/webhooks/thin-event-idempotency
   https://dev.to/topedge_ai/idempotent-shopify-webhooks-in-node-stop-sending-the-same-whatsapp-message-twice-2feh
   https://hopwire.to/guides/shopify-webhook-duplicates
2. **Events lost for good.** Shopify retries 8x over 4h then may delete
   the subscription; WooCommerce never retries and auto-disables after
   repeated failures without notifying anyone; Stripe retries up to
   3 days. Providers explicitly say: do not rely on webhooks alone, run
   reconciliation.
   https://encore.dev/articles/ecommerce-shopify-order-sync-backend
   https://hookdeck.com/webhooks/woocommerce/guide-duplicates-ordering-retries-timeouts
   https://uniano.dev/en/blog/woocommerce-webhook-disabled/
3. **Signature checks break after framework changes** (JSON parser eats
   the raw body; re-serialization changes bytes), on both Stripe and
   Shopify HMAC schemes.
   https://kalvyai.com/blog/shopify-webhooks-reliability
4. **Sync failures invisible until a customer complains.** Failed ERP/CRM
   jobs sit in log files; mature integrations make each failure visible,
   categorized, replayable (dead-letter), and alert on age.
   https://systemsyncer.com/guides/handle-failed-erp-sync-jobs/
   http://botlabs.agency/blog/dead-letter-queue-replay/
5. **Partial refunds mis-booked.** `amount_refunded` is cumulative, not a
   delta; `refunded` stays false until fully refunded, so partials are
   missed or double-counted (partial then full can reverse more than the
   charge).
   https://chargebell.com/glossary/partial-refund
   https://github.com/freeperro/gdx_dispatch/blob/HEAD/docs/design/stripe-refund-reconciliation-plan.md
   https://dev.to/techhub_asia/duplicate-and-delayed-payment-webhooks-in-ecommerce-making-order-state-safe-l0n
6. **Replay creating duplicates** when the first attempt landed but the
   confirmation was lost -- replay must reuse the original event ID so
   the receiver dedupes. (Same sources as 4.)
7. **Test/live confusion**: test-mode events/secrets reaching production.
   (General provider guidance; specific incident threads unverified.)

### Mapping: pain -> demo handling -> code

| Pain | Demo does | Code |
|---|---|---|
| 1 duplicates (incl. new event ID, same change) | Event ledger + forward-only state machine + cumulative refund max | `src/webhook.js`, `src/orders.js` |
| 2 lost events | `/api/reconciliation` gap report (paid orders missing CRM sync, dead letters) | `src/app.js` |
| 3 signature breakage | Raw-body route before JSON parser, WHY comments | `src/app.js`, `src/webhook.js` |
| 4 invisible failures | sync_log stores payload; `?status=failed` dead-letter list; `/api/status` counts | `src/crm.js`, `src/app.js` |
| 5 partial refunds | `partially_refunded` state, `refunded_cents`, cumulative-max apply | `src/orders.js` applyRefund |
| 6 replay duplicates | `POST /api/sync-log/:id/replay` reuses original eventId+payload; success replay refused | `src/crm.js` replaySync |
| 7 test/live | `livemode` mismatch rejected 400; mode in `/health` + `/api/status` | `src/webhook.js`, `src/config.js` |

Out of scope (and why): real provider reconciliation pull (needs client
API credentials -- the report shows the gap list it would work from);
alerting on dead-letter age (needs a mail/ops channel; status endpoint
exposes the count); multi-currency/timezone reporting (single-currency
demo; amounts are integer cents, timestamps UTC ISO).
