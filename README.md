# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery order dispatch backend with spatial rider location indexing, atomic race-safe offer assignment, HMAC-SHA256 payment webhooks, real-time SSE tracking, OpenAPI 3.1 docs (`/docs`), and Gemini-powered grounded order support.

## Architecture

Single deployable Express + TypeScript service with clean domain modules:

- `server/config.ts` — Environment configuration (`ENABLE_EVAL_HOOKS`, `WEBHOOK_SECRET`, `JWT_SECRET`, dispatch tuning).
- `server/auth.ts` — HS256 JWT signing/verification, `scrypt` password hashing, RBAC middleware, and timing-safe HMAC-SHA256 webhook verification.
- `server/stateMachine.ts` — Strict order FSM (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus cancellation rules) enforcing payment-before-accept and role ownership.
- `server/utils/geo.ts` — Haversine distance, dynamic ETA calculation, and an O(1)-write / local-cell-ring-read `SpatialLocationIndex` (in-memory Redis GEO analog) with surge density computation.
- `server/store.ts` — Authoritative state engine enforcing idempotency keys, payment webhook deduplication, 60-second silent rider eviction, atomic offer acceptance, batching metadata, and delay classification.
- `server/queue.ts` — Async priority dispatch worker driven by an in-memory queue (never runs inside HTTP request handlers), with 30-second offer timeout escalation, radius expansion, 2-order route batching, and surge-aware prioritization.
- `server/realtime.ts` — Server-Sent Events (SSE) gateway for `GET /api/orders/:id/track` and `GET /api/ops/stream`.
- `server/aiSupport.ts` — Grounded `POST /api/support/ask` powered by `@google/genai` (`gemini-helium`) using function calling (`get_order_status`, `get_rider_and_eta`, `get_order_timeline_and_delays`, `classify_delay_reason`).
- `server/openapi.ts` — OpenAPI 3.1 spec at `/openapi.json` and self-contained docs UI at `/docs`.
- `src/` — Optional live operations dashboard visualizing the spatial grid, orders ledger, dispatch queue/invariants, and AI support trace over SSE.

## Key API Contracts

| Endpoint | Purpose |
| --- | --- |
| `POST /api/eval/actors` | Provision `{ riders, restaurants, customers }` with JWT tokens (`ENABLE_EVAL_HOOKS=true`). |
| `POST /api/orders` | Idempotent order creation requiring `Idempotency-Key` header. Returns `id`, `status`, `total`. |
| `GET /api/orders/:id` | Fetch order status, total, rider coordinates, ETA, and history. |
| `POST /api/orders/:id/status` | Advance legal order state machine transitions (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`). |
| `GET /api/orders/:id/track` | Real-time SSE stream (`snapshot`, `status`, `location`, `dispatch`, `delay` events). Accepts `Authorization: Bearer` or `?token=`. |
| `POST /api/riders/:id/location` | High-frequency GPS ping ingestion (every 5s); updates spatial index and broadcasts live ETA. |
| `GET /api/riders/:id/offers` | Returns `{ offers: [{ offer_id, order_id, ... }] }`. |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic offer acceptance (prevents double assignment, capacity overflow, and late timeout accepts). |
| `POST /api/payments/webhook` | Signed webhook (`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`). Verified against `WEBHOOK_SECRET`. |
| `POST /api/support/ask` | Grounded AI support answering status/delay questions strictly via tool calls. |
| `POST /api/ops/delays/classify` | Delay reason classification across orders for ops triage. |
| `GET /docs` | Interactive OpenAPI 3.1 documentation. |

## Walkthrough Notes

1. **How double assignment is prevented:**
   - Dispatch runs asynchronously in `DispatchQueueWorker` (serialized single worker loop).
   - `store.acceptOfferAtomic()` executes synchronously inside Node.js without yielding across `await` boundaries, checking `offer.status === PENDING`, `Date.now() < offer.expiresAt`, `order.assignedRiderId === null`, and `rider.activeOrderIds.length < rider.capacity` before committing and cancelling all other offers for that order.
   - Even if two parallel requests hit `/accept` simultaneously, only the first commits; the second receives `409 ORDER_ALREADY_ASSIGNED` (or idempotent `200` if it is the exact same rider retrying).

2. **What happens when a rider accepts after the 30s timeout:**
   - Both the 500ms background sweeper and the lazy check inside `acceptOfferAtomic()` compare `now >= offer.expiresAt`.
   - The offer is marked `EXPIRED`, the late accept is rejected with `409 OFFER_EXPIRED`, and the order is automatically re-enqueued with that rider excluded so the next nearest available rider receives a fresh offer.

3. **How location writes scale for 50k orders/day:**
   - Each GPS ping is an O(1) hash-map cell update in `SpatialLocationIndex` (`0.01°` grid cells ≈ 1.1km), avoiding full-fleet scans.
   - Radius queries only scan the local bounding ring of neighboring cells and prune offline riders (`lastPingAt` older than 60s).
   - ETA updates and SSE broadcasts fan out strictly to subscribers of orders actively assigned to that rider.

## Environment Variables

See `.env.example`. For automated evaluation deployments:
- `ENABLE_EVAL_HOOKS=true`
- `WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `GEMINI_API_KEY=<your-key>` (for `POST /api/support/ask`)

## Running Locally & Testing

```bash
npm run dev       # Start full-stack server on port 3000
npm run test      # Run integration & 100-rider/300-order concurrency race tests
npm run simulate  # Run standalone HTTP simulator (100 riders, 200 orders)
npm run build     # Build frontend + server bundle
```
