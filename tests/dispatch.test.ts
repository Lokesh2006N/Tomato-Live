import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.ts';
import { signWebhookPayload } from '../server/auth.ts';
import { config } from '../server/config.ts';
import { dispatchWorker } from '../server/queue.ts';
import { realtime } from '../server/realtime.ts';
import { store } from '../server/store.ts';
import { OrderStatus } from '../server/types.ts';

let server: http.Server;
let baseUrl = '';

async function req(
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {}
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let bodyStr: string | undefined;
  if (options.rawBody !== undefined) {
    bodyStr = options.rawBody;
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
  } else if (options.body !== undefined) {
    bodyStr = JSON.stringify(options.body);
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: bodyStr,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

before(async () => {
  store.reset();
  dispatchWorker.reset();
  realtime.start();
  dispatchWorker.start();
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  dispatchWorker.stop();
  realtime.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('M1 & M2: idempotent order creation, payment gate, and illegal state transitions rejected', async () => {
  store.reset();
  dispatchWorker.reset();

  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
  });
  assert.equal(actors.status, 200);
  const rest = actors.json.restaurants[0];
  const cust = actors.json.customers[0];

  // Missing auth rejected
  const unauth = await req('/api/orders', { method: 'POST', body: { restaurant_id: rest.id } });
  assert.equal(unauth.status, 401);

  // Create order with Idempotency-Key
  const payload = {
    restaurant_id: rest.id,
    items: [{ name: 'Pizza', quantity: 2, unit_price: 12.5 }],
  };
  const o1 = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'idem-test-1' },
    body: payload,
  });
  assert.equal(o1.status, 201);
  assert.equal(o1.json.status, 'PLACED');
  assert.equal(o1.json.total, 25);

  // Replay with same key returns same order id
  const o2 = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'idem-test-1' },
    body: payload,
  });
  assert.equal(o2.status, 200);
  assert.equal(o2.json.id, o1.json.id);

  // Reuse key with different body rejected
  const conflict = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'idem-test-1' },
    body: { restaurant_id: rest.id, total: 99 },
  });
  assert.equal(conflict.status, 409);

  // Restaurant cannot accept before payment succeeds
  const unpaidAccept = await req(`/api/orders/${o1.json.id}/status`, {
    method: 'POST',
    token: rest.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(unpaidAccept.status, 409);
  assert.equal(unpaidAccept.json.error.code, 'PAYMENT_REQUIRED');

  // Illegal transition PLACED -> DELIVERED rejected
  const illegal = await req(`/api/orders/${o1.json.id}/status`, {
    method: 'POST',
    token: rest.token,
    body: { status: 'DELIVERED' },
  });
  assert.equal(illegal.status, 409);
  assert.equal(illegal.json.error.code, 'ILLEGAL_STATE_TRANSITION');
});

test('M6: forged and expired webhooks rejected; valid webhook accepted idempotently', async () => {
  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
  });
  const rest = actors.json.restaurants[0];
  const cust = actors.json.customers[0];

  const order = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'idem-pay-1' },
    body: { restaurant_id: rest.id, total: 19.99 },
  });
  const rawBody = JSON.stringify({
    id: 'evt_pay_001',
    type: 'payment.succeeded',
    data: { order_id: order.json.id, amount: 19.99 },
  });
  const nowSec = Math.floor(Date.now() / 1000);

  // Forged signature rejected
  const forged = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': `t=${nowSec},v1=deadbeef` },
    rawBody,
  });
  assert.equal(forged.status, 401);

  // Expired timestamp rejected
  const oldTs = nowSec - 600;
  const expiredSig = signWebhookPayload(rawBody, oldTs, config.webhookSecret);
  const expired = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': expiredSig },
    rawBody,
  });
  assert.equal(expired.status, 401);

  // Valid signature succeeds and accepts order
  const validSig = signWebhookPayload(rawBody, nowSec, config.webhookSecret);
  const ok1 = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': validSig },
    rawBody,
  });
  assert.equal(ok1.status, 200);
  assert.equal(ok1.json.duplicate, false);
  assert.equal(ok1.json.order_status, 'ACCEPTED');

  // Replayed identical event id is idempotently ignored
  const ok2 = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': validSig },
    rawBody,
  });
  assert.equal(ok2.status, 200);
  assert.equal(ok2.json.duplicate, true);
});

test('M3 & M4: 60s silent rider goes offline; late accept after offer timeout rejected & reassigned', async () => {
  store.reset();
  dispatchWorker.reset();

  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 },
  });
  const [r1, r2] = actors.json.riders;
  const rest = actors.json.restaurants[0];
  const cust = actors.json.customers[0];

  // Position r1 closest, r2 slightly farther
  await req(`/api/riders/${r1.id}/location`, {
    method: 'POST',
    token: r1.token,
    body: { lat: 12.9716, lng: 77.5946 },
  });
  await req(`/api/riders/${r2.id}/location`, {
    method: 'POST',
    token: r2.token,
    body: { lat: 12.976, lng: 77.599 },
  });

  // Create, pay, mark READY
  const ord = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'idem-timeout-1' },
    body: { restaurant_id: rest.id, total: 22 },
  });
  const payBody = JSON.stringify({
    id: 'evt_timeout_1',
    type: 'payment.succeeded',
    data: { order_id: ord.json.id, amount: 22 },
  });
  await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhookPayload(payBody, Math.floor(Date.now() / 1000)) },
    rawBody: payBody,
  });
  await req(`/api/orders/${ord.json.id}/status`, {
    method: 'POST',
    token: rest.token,
    body: { status: OrderStatus.READY },
  });

  // Wait for async queue to offer to nearest rider r1
  await new Promise((r) => setTimeout(r, 80));
  const offers1 = await req(`/api/riders/${r1.id}/offers`, { token: r1.token });
  assert.equal(offers1.json.offers.length, 1);
  const firstOfferId = offers1.json.offers[0].offer_id;

  // Simulate timeout expiring
  const offerObj = store.offers.get(firstOfferId)!;
  offerObj.expiresAt = Date.now() - 1_000;

  // Attempt late accept after timeout -> must be rejected with 409 OFFER_EXPIRED
  const lateAccept = await req(`/api/riders/${r1.id}/offers/${firstOfferId}/accept`, {
    method: 'POST',
    token: r1.token,
  });
  assert.equal(lateAccept.status, 409);
  assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

  // Re-dispatch offers to next rider r2
  await new Promise((r) => setTimeout(r, 100));
  const offers2 = await req(`/api/riders/${r2.id}/offers`, { token: r2.token });
  assert.equal(offers2.json.offers.length, 1);
  assert.equal(offers2.json.offers[0].order_id, ord.json.id);

  // Silent rider goes offline after >60s
  const rider1Rec = store.riders.get(r1.id)!;
  rider1Rec.lastPingAt = Date.now() - 65_000;
  const offlineIds = store.sweepOfflineRiders();
  assert.ok(offlineIds.includes(r1.id));
  assert.equal(rider1Rec.online, false);
});

test('G1 Concurrency race: 100 riders, 300 orders -> zero double assignment & zero capacity overflow', async () => {
  store.reset();
  dispatchWorker.reset();

  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: 100,
      restaurants: 10,
      customers: 50,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });
  const riders: Array<{ id: string; token: string; capacity: number }> = actors.json.riders;
  const restaurants: Array<{ id: string; token: string }> = actors.json.restaurants;
  const customers: Array<{ id: string; token: string }> = actors.json.customers;

  // Create 300 orders concurrently, pay via signed webhook, mark READY
  const orderIds: string[] = [];
  await Promise.all(
    Array.from({ length: 300 }).map(async (_, idx) => {
      const rest = restaurants[idx % restaurants.length];
      const cust = customers[idx % customers.length];
      const created = await req('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': `race-ord-${idx}` },
        body: { restaurant_id: rest.id, total: 15 + (idx % 10) },
      });
      const ordId = created.json.id as string;
      orderIds.push(ordId);

      const payBody = JSON.stringify({
        id: `evt_race_${idx}`,
        type: 'payment.succeeded',
        data: { order_id: ordId, amount: created.json.total },
      });
      await req('/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signWebhookPayload(payBody, Math.floor(Date.now() / 1000)) },
        rawBody: payBody,
      });

      await req(`/api/orders/${ordId}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: OrderStatus.READY },
      });
    })
  );

  // Multiple accept rounds as async queue dispatches orders across 100 riders (capacity 2 => 200 concurrent slots)
  let totalAccepted = 0;
  for (let round = 0; round < 6; round++) {
    await new Promise((r) => setTimeout(r, 120));
    const batch: Promise<unknown>[] = [];
    for (const rider of riders) {
      const offersRes = await req(`/api/riders/${rider.id}/offers`, { token: rider.token });
      for (const offer of offersRes.json.offers) {
        // Fire duplicate parallel accept calls for the exact same offer to prove atomicity
        batch.push(
          req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rider.token,
          }).then((res) => {
            if (res.status === 200 && res.json.accepted && !res.json.idempotent) {
              totalAccepted += 1;
            }
          })
        );
        batch.push(
          req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rider.token,
          })
        );
      }
    }
    await Promise.all(batch);
  }

  assert.ok(totalAccepted > 0, 'Expected riders to accept dispatched orders');
  assert.ok(totalAccepted <= 200, `Expected at most 200 active assignments (100 riders x cap 2), got ${totalAccepted}`);

  const invariants = store.verifyInvariants();
  assert.equal(invariants.ok, true, `Invariant violation: ${JSON.stringify(invariants)}`);
  assert.equal(invariants.doubleAssignments.length, 0);
  assert.equal(invariants.capacityViolations.length, 0);
});

test('E2E: auth, demo isolation, SSE live tracking, ETA updates, RBAC, and formatted raw-body webhooks', async () => {
  store.reset();
  dispatchWorker.reset();

  // Seed a demo rider right at city center to verify it never steals an eval order
  const demoRider = store.createRider({
    name: 'Demo Rider',
    capacity: 2,
    location: { lat: 12.9716, lng: 77.5946 },
    online: true,
    isDemo: true,
  });
  assert.equal(demoRider.isDemo, true);

  // Register & login flow
  const email = `e2e_${Date.now()}@tomato.test`;
  const reg = await req('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'password123', name: 'E2E User', role: 'customer' },
  });
  assert.equal(reg.status, 201);
  const badLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'wrong' },
  });
  assert.equal(badLogin.status, 401);
  const login = await req('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'password123' },
  });
  assert.equal(login.status, 200);
  const me = await req('/api/auth/me', { token: login.json.token });
  assert.equal(me.status, 200);

  // Provision eval actors at exact same coordinates as demo rider
  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });
  const [r1, r2] = actors.json.riders;
  const rest = actors.json.restaurants[0];
  const cust = actors.json.customers[0];

  await req(`/api/riders/${r1.id}/location`, {
    method: 'POST',
    token: r1.token,
    body: { lat: 12.9716, lng: 77.5946 },
  });
  await req(`/api/riders/${r2.id}/location`, {
    method: 'POST',
    token: r2.token,
    body: { lat: 12.99, lng: 77.62 },
  });

  const created = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': 'e2e-sse-1' },
    body: {
      restaurant_id: rest.id,
      items: [{ name: 'Tacos', quantity: 2, unit_price: 9.5 }],
    },
  });
  assert.equal(created.status, 201);
  const oid = created.json.id as string;

  // Open SSE tracking stream before updates
  const ac = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/orders/${oid}/track`, {
    headers: { Authorization: `Bearer ${cust.token}` },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));

  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = decoder.decode((await reader.read()).value, { stream: true });
  assert.ok(sseText.includes('event: snapshot'));

  // Formatted raw-body JSON webhook with string amount
  const rawWebhook = `{\n  "id": "evt_e2e_ws_1",\n  "type": "payment.succeeded",\n  "data": { "order_id": "${oid}", "amount": "19.00" }\n}`;
  const payRes = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhookPayload(rawWebhook, Math.floor(Date.now() / 1000)) },
    rawBody: rawWebhook,
  });
  assert.equal(payRes.status, 200);
  assert.equal(payRes.json.order_status, 'ACCEPTED');

  // Mark READY -> must offer to eval rider r1, NOT demoRider
  const ready = await req(`/api/orders/${oid}/status`, {
    method: 'POST',
    token: rest.token,
    body: { status: OrderStatus.READY },
  });
  assert.equal(ready.status, 200);
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(store.getOffersForRider(demoRider.id, false).length, 0);
  const offersR1 = await req(`/api/riders/${r1.id}/offers`, { token: r1.token });
  const match = offersR1.json.offers.find((o: { order_id: string }) => o.order_id === oid);
  assert.ok(match, 'Expected eval rider r1 to receive the offer');

  // Accept, move rider, pick up, deliver
  const acc = await req(`/api/riders/${r1.id}/offers/${match.offer_id}/accept`, {
    method: 'POST',
    token: r1.token,
  });
  assert.equal(acc.status, 200);

  await req(`/api/riders/${r1.id}/location`, {
    method: 'POST',
    token: r1.token,
    body: { lat: 12.974, lng: 77.597, speed_mps: 8 },
  });

  const pu = await req(`/api/orders/${oid}/status`, {
    method: 'POST',
    token: r1.token,
    body: { status: OrderStatus.PICKED_UP },
  });
  assert.equal(pu.status, 200);
  assert.ok(pu.json.eta_seconds > 0);

  // Cross-tenant RBAC check
  const forbidden = await req(`/api/orders/${oid}`, { token: r2.token });
  assert.equal(forbidden.status, 403);

  const del = await req(`/api/orders/${oid}/status`, {
    method: 'POST',
    token: r1.token,
    body: { status: OrderStatus.DELIVERED },
  });
  assert.equal(del.status, 200);

  // Drain buffered SSE events
  const readWithTimeout = () =>
    Promise.race([reader.read(), new Promise<{ done: true; value?: undefined }>((r) => setTimeout(() => r({ done: true }), 150))]);
  for (let i = 0; i < 8; i++) {
    const chunk = await readWithTimeout();
    if (chunk.done || !chunk.value) break;
    sseText += decoder.decode(chunk.value, { stream: true });
  }
  ac.abort();

  assert.ok(sseText.includes('event: status'), 'Missing status SSE event');
  assert.ok(sseText.includes('event: location'), 'Missing location SSE event');

  // Illegal cancel after delivery
  const badCancel = await req(`/api/orders/${oid}/status`, {
    method: 'POST',
    token: cust.token,
    body: { status: OrderStatus.CANCELLED },
  });
  assert.equal(badCancel.status, 409);
});

