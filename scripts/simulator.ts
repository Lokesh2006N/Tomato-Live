import crypto from 'node:crypto';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.SIM_RIDERS || 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS || 200);
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY || 2);

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

function signWebhook(rawBody: string, tsSec: number): string {
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${tsSec}.${rawBody}`).digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

async function api(path: string, opts: { method?: string; token?: string; headers?: Record<string, string>; body?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  console.log(`Tomato Live Simulator -> ${BASE_URL}`);
  console.log(`Provisioning ${NUM_RIDERS} riders (capacity ${RIDER_CAPACITY}), 10 restaurants, 40 customers...`);

  const actorRes = await api('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: 10,
      customers: 40,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (actorRes.status !== 200) {
    throw new Error(`Failed to provision actors: ${JSON.stringify(actorRes.data)}`);
  }

  const riders: Actor[] = actorRes.data.riders;
  const restaurants: Actor[] = actorRes.data.restaurants;
  const customers: Actor[] = actorRes.data.customers;

  const riderCoords = riders.map((_, i) => {
    const angle = (i / riders.length) * Math.PI * 2;
    return {
      lat: 12.9716 + Math.sin(angle) * 0.008,
      lng: 77.5946 + Math.cos(angle) * 0.008,
    };
  });

  // Start background rider GPS ping loop (simulates moving riders)
  let running = true;
  const pingLoop = (async () => {
    while (running) {
      await Promise.all(
        riders.map(async (r, i) => {
          riderCoords[i].lat += (Math.random() - 0.5) * 0.0008;
          riderCoords[i].lng += (Math.random() - 0.5) * 0.0008;
          await api(`/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: JSON.stringify({
              lat: riderCoords[i].lat,
              lng: riderCoords[i].lng,
              speed_mps: 8.5,
            }),
          });
        })
      );
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();

  console.log(`Dispatching ${NUM_ORDERS} orders with signed payment webhooks...`);
  let assignedCount = 0;
  let deliveredCount = 0;
  const activeOrdersByRider = new Map<string, string[]>();

  const startMs = Date.now();
  await Promise.all(
    Array.from({ length: NUM_ORDERS }).map(async (_, idx) => {
      const rest = restaurants[idx % restaurants.length];
      const cust = customers[idx % customers.length];
      const total = 12 + (idx % 20);
      const ordRes = await api('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': `sim-${Date.now()}-${idx}` },
        body: JSON.stringify({ restaurant_id: rest.id, total }),
      });
      if (ordRes.status !== 201 && ordRes.status !== 200) return;
      const orderId = ordRes.data.id as string;

      const payBody = JSON.stringify({
        id: `evt_sim_${idx}_${Date.now()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      await api('/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signWebhook(payBody, Math.floor(Date.now() / 1000)) },
        body: payBody,
      });

      await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: JSON.stringify({ status: 'READY' }),
      });
    })
  );

  // Poll offers, accept, pickup, and deliver
  for (let tick = 0; tick < 16 && deliveredCount < NUM_ORDERS; tick++) {
    await new Promise((r) => setTimeout(r, 400));
    await Promise.all(
      riders.map(async (r) => {
        const offersRes = await api(`/api/riders/${r.id}/offers`, { token: r.token });
        const offers: Array<{ offer_id: string; order_id: string }> = offersRes.data.offers ?? [];
        for (const off of offers) {
          const acc = await api(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            token: r.token,
          });
          if (acc.status === 200 && acc.data.accepted && !acc.data.idempotent) {
            assignedCount += 1;
            const list = activeOrdersByRider.get(r.id) ?? [];
            list.push(off.order_id);
            activeOrdersByRider.set(r.id, list);
          }
        }

        // Complete pickup + delivery for currently carried orders
        const carrying = [...(activeOrdersByRider.get(r.id) ?? [])];
        for (const ordId of carrying) {
          const p = await api(`/api/orders/${ordId}/status`, {
            method: 'POST',
            token: r.token,
            body: JSON.stringify({ status: 'PICKED_UP' }),
          });
          if (p.status === 200) {
            const d = await api(`/api/orders/${ordId}/status`, {
              method: 'POST',
              token: r.token,
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (d.status === 200) {
              deliveredCount += 1;
              activeOrdersByRider.set(
                r.id,
                (activeOrdersByRider.get(r.id) ?? []).filter((id) => id !== ordId)
              );
            }
          }
        }
      })
    );
  }

  running = false;
  await pingLoop;

  const health = await api('/health');
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log('\n--- Simulation Summary ---');
  console.log(`Elapsed: ${elapsedSec}s`);
  console.log(`Orders Created: ${NUM_ORDERS}`);
  console.log(`Assigned: ${assignedCount}`);
  console.log(`Delivered: ${deliveredCount}`);
  console.log(`Invariants OK: ${health.data.invariants?.ok}`);
  console.log(`Double Assignments: ${health.data.invariants?.doubleAssignments?.length ?? 0}`);
  console.log(`Capacity Violations: ${health.data.invariants?.capacityViolations?.length ?? 0}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
