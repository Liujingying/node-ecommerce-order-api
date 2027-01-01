# E-commerce Order API + Payment Webhook + CRM Sync (Node.js)

**For store owners and the developers who help them:** this is a small,
working backend that takes orders, confirms payment safely, and keeps your
CRM in sync — built around the three things that actually break in real
store integrations: webhooks you can't trust, the same payment event
arriving twice, and order sync that silently fails when another system is
down.

> **Honest note:** this is a demo/portfolio project, not a past client
> system. The payment provider and CRM are sandbox mocks included in the
> app, so you can run and click through everything with no accounts or
> keys. The reliability patterns — signature verification, idempotency,
> retries, audit logs — are implemented the production way.

![Admin dashboard screenshot placeholder](docs/screenshot-admin.png)
<!-- Screenshot placeholder: capture the admin page after creating and paying
     an order, save as docs/screenshot-admin.png before publishing. -->

## What it does for a store

- **Orders come in through a REST API** — products, prices, and totals are
  always read from the database, so a tampered browser request can't change
  what a customer pays.
- **Payment is confirmed by signed webhook, not by the customer's browser.**
  The endpoint verifies the provider's HMAC signature on the raw request
  body (Stripe-style `t=...,v1=...`), rejects stale/replayed signatures,
  and only then marks the order paid. Failed payments keep the order
  payable; refunds move it to `refunded`.
- **Duplicate deliveries are harmless.** Payment providers retry webhooks
  for days, so the same event *will* arrive twice. Every event ID is
  recorded in a ledger; a repeat is acknowledged and ignored — no double
  fulfilment, no double emails.
- **Your CRM stays in sync.** Each order event (created, paid, shipped,
  completed, cancelled, refunded) is pushed as a signed payload with a
  unique event ID, retried with backoff if the CRM is briefly down, and
  written to a sync log you can inspect. The included mock CRM shows the
  receiving side: verify signature, dedupe by event ID.
- **Customers get their confirmation email** — queued in a notification
  outbox the moment payment succeeds (stubbed for the demo; wire SMTP/SES
  in production), without slowing down the webhook response.
- **You can run the shop from the admin page**: log in (JWT-protected),
  create orders, search/filter by status or customer, export orders to
  CSV for your spreadsheet/accounting, advance fulfilment, and see exactly
  what synced and what didn't.

## Typical requests this maps to

| If you need… | This demo shows… |
|---|---|
| "Add Stripe payments + webhook to my Node app" | Signed webhook pipeline with idempotent handling and tests |
| "Orders aren't reaching my CRM / arrive twice" | Signed, deduped, retried sync with a visible log |
| "Shopify/WooCommerce orders into our system" | The same webhook + state-machine + sync pattern, provider-swappable |
| "An admin view + CSV export for orders" | JWT admin page, status/search filters, CSV download |
| "Email customers when payment succeeds" | Notification outbox triggered after payment, ack stays fast |

## Reliability details (plain English)

- **Verify before trusting:** signature checked on the exact bytes sent,
  before any JSON parsing — the #1 cause of "signature verification
  failed" in Express apps is parsing first.
- **Acknowledge fast, work after:** the webhook returns 200 as soon as the
  event is safely recorded; CRM sync and email run afterwards, so a slow
  third party never causes provider timeouts and retry storms.
- **Out-of-order safe:** a refund notice arriving before the payment notice
  can't corrupt the order; state only moves forward through an explicit
  state machine (`pending → paid → shipped → completed`, plus `cancelled`
  and `refunded`). Illegal moves are rejected, not silently applied.
- **Unknown events don't loop:** event types the system doesn't handle are
  acknowledged, not errored — otherwise the provider retries them forever.
- **Everything is logged:** processed webhook events, CRM delivery
  attempts with last error, queued notifications.

The design choices are traced to real Upwork demand, common webhook
pitfalls, and established open-source patterns (stripe-samples, Svix,
Express) in [RESEARCH_NOTES.md](RESEARCH_NOTES.md).

## Try it in two minutes

```bash
npm install
npm start        # http://127.0.0.1:3000  (admin page at /)
npm test         # 23 tests: signatures, idempotency, states, sync, CSV…
```

Demo login: `admin` / `demo1234`. Zero configuration needed; see
`.env.example` for overrides.

1. Log in, create an order — it starts `pending`; an `order.created` event
   appears in the CRM sync log.
2. **Simulate payment** — a correctly signed webhook runs through the real
   verification pipeline; the order becomes `paid`, a confirmation email is
   queued, and `order.paid` syncs to the CRM.
3. **Replay same webhook** — the identical event is delivered again and
   acknowledged as a duplicate. Nothing changes. That's the protection
   your store needs when providers retry.
4. Ship → Complete. Try cancelling afterwards, or shipping an unpaid
   order — the state machine refuses.
5. Filter orders by status/customer, or download the CSV export.

## Tech stack

Node.js ≥ 22.5 · Express 4 (only dependency) · SQLite via built-in
`node:sqlite` (real SQL + transactions, nothing to compile) · HS256 JWT and
webhook HMAC on `node:crypto`, kept visible rather than hidden in libraries
· plain HTML/JS admin page · `node:test` suite.

```
Customer ──POST /api/orders──► ┌──────────────────────────────┐
Admin ─────JWT────────────────► │  Express API                 │
Payment provider               │  ├─ products / orders / CSV  │
  └─signed webhook────────────► │  ├─ verify → dedupe → state  │
                               │  ├─ email outbox             │
                               │  └─ CRM sync (signed, retry) │
                               └──────┬───────────────┬───────┘
                                 SQLite DB      mock CRM receiver
```

## Adapting this to your project

- **Real Stripe:** swap the sandbox secret for your endpoint's `whsec_…`,
  map Stripe event types (`checkout.session.completed`,
  `charge.refunded`, …) onto the same pipeline. Verification and
  idempotency code carry over unchanged. You add live keys yourself; a
  developer never needs them.
- **Your CRM/ERP:** point `CRM_URL` at the real endpoint and adjust the
  payload mapping; signing, dedupe IDs, retries, and the sync log stay.
- **Email:** drain the `notifications` outbox with SMTP/SES/SendGrid.
- **Scale:** SQLite suits a single-instance small store; swap the storage
  layer for PostgreSQL/MySQL and move delivery retries to a queue such as
  BullMQ when volume grows. Event formats and dedupe design don't change.

## Problems this prevents

These are the failures store owners and developers actually complain
about with payment webhooks and order sync -- each one is handled here
and covered by a test:

- **Duplicate orders, emails, or credits** when the payment provider
  retries a webhook. Every event is recorded once; repeats are harmless.
- **Orders silently missing from your CRM** when it was down. Failed
  syncs land in a visible dead-letter list and can be replayed safely
  (replay reuses the original event ID, so it cannot create a duplicate).
- **Paid orders nobody notices are out of sync.** A reconciliation
  report lists paid orders that never reached the CRM.
- **Partial refunds closing the whole order, or being double-counted.**
  Refunds track the cumulative refunded amount; partial refunds keep
  the order open.
- **Test payments marking real orders paid.** Test-mode events are
  rejected by a live deployment (and vice versa).
- **"It worked until we updated the framework"** signature failures.
  Webhook signatures are verified against the exact raw bytes, before
  any JSON parsing.

## Limitations

Sandbox payment/CRM mocks (no real money moves); demo credentials and
secrets are defaults for local running only; single-process retry loop
with persistent log rather than a distributed queue; no subscriptions,
tax, or multi-currency handling.
