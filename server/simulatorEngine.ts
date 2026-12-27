import crypto from 'node:crypto';
import { dispatchWorker } from './queue.ts';
import { realtime } from './realtime.ts';
import { store } from './store.ts';
import { OrderStatus, Role } from './types.ts';
import { movePointToward } from './utils/geo.ts';

const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

const RESTAURANT_NAMES = [
  'Spice Route Kitchen',
  'Mamma Mia Trattoria',
  'Bento & Bowl',
  'Charcoal Tandoor',
  'Noodle House Express',
  'Greenleaf Salads',
  'Taco Mercado',
  'Burger Foundry',
];

const MENU_ITEMS = [
  { name: 'Margherita Pizza', unit_price: 14.5 },
  { name: 'Paneer Tikka Bowl', unit_price: 12.0 },
  { name: 'Spicy Ramen', unit_price: 15.25 },
  { name: 'Crispy Tacos (3)', unit_price: 11.75 },
  { name: 'Double Smash Burger', unit_price: 13.5 },
  { name: 'Truffle Fries', unit_price: 6.5 },
];

class LiveSimulatorEngine {
  private running = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private spawnTimer: NodeJS.Timeout | null = null;
  private riderIds: string[] = [];
  private restaurantIds: string[] = [];
  private customerIds: string[] = [];
  private ordersToSpawn = 0;
  private spawnedOrders = 0;

  public seedInitialDemoScene(): { riders: number; restaurants: number; customers: number } {
    if (store.restaurants.size > 0 && store.riders.size > 0) {
      return {
        riders: store.riders.size,
        restaurants: store.restaurants.size,
        customers: store.customers.size,
      };
    }
    this.ensureActors(18, 6, 12);

    // Seed 6 live orders across realistic lifecycle stages so the map feels immediately informative
    for (let i = 0; i < 6; i++) {
      const restId = this.restaurantIds[i % this.restaurantIds.length];
      const custId = this.customerIds[i % this.customerIds.length];
      const item = MENU_ITEMS[i % MENU_ITEMS.length];
      const { order } = store.createOrder({
        idempotencyKey: `seed_order_${i}_${Date.now()}`,
        actorId: custId,
        actorRole: Role.CUSTOMER,
        customerId: custId,
        restaurantId: restId,
        items: [{ name: item.name, quantity: 1 + (i % 2), unit_price: item.unit_price }],
        isDemo: true,
      });

      // Leave 1 order awaiting payment webhook to showcase M6
      if (i === 5) continue;

      store.processPaymentWebhook({
        eventId: `evt_seed_${crypto.randomBytes(4).toString('hex')}`,
        type: 'payment.succeeded',
        orderId: order.id,
        amount: order.total,
        signatureTimestamp: Math.floor(Date.now() / 1000),
      });

      if (i < 4) {
        store.transitionOrderStatus({
          orderId: order.id,
          to: OrderStatus.READY,
          actorId: restId,
          actorRole: Role.RESTAURANT,
        });
      }
    }

    return {
      riders: this.riderIds.length,
      restaurants: this.restaurantIds.length,
      customers: this.customerIds.length,
    };
  }

  public start(params?: { riders?: number; orders?: number }): {
    running: boolean;
    riders: number;
    targetOrders: number;
  } {
    const targetRiders = Math.max(5, Math.min(120, params?.riders ?? 28));
    const targetOrders = Math.max(1, Math.min(300, params?.orders ?? 40));

    this.ensureActors(targetRiders, 8, Math.max(20, Math.min(60, Math.ceil(targetOrders / 2))));
    this.ordersToSpawn = targetOrders;
    this.spawnedOrders = 0;

    if (this.running) {
      return { running: true, riders: this.riderIds.length, targetOrders: this.ordersToSpawn };
    }

    this.running = true;

    // Spawn orders steadily
    this.spawnTimer = setInterval(() => {
      if (!this.running) return;
      if (this.spawnedOrders >= this.ordersToSpawn) {
        if (this.spawnTimer) {
          clearInterval(this.spawnTimer);
          this.spawnTimer = null;
        }
        return;
      }
      this.spawnOneOrder();
    }, 650);

    // Move riders + auto-accept offers + progress pickups/deliveries every 1s
    this.tickTimer = setInterval(() => {
      if (!this.running) return;
      this.stepSimulation();
    }, 1_000);

    if (typeof this.spawnTimer.unref === 'function') this.spawnTimer.unref();
    if (typeof this.tickTimer.unref === 'function') this.tickTimer.unref();

    realtime.publishOpsEvent('simulator_status', this.getStatus());
    return { running: true, riders: this.riderIds.length, targetOrders: this.ordersToSpawn };
  }

  public stop(): { running: boolean } {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.spawnTimer) {
      clearInterval(this.spawnTimer);
      this.spawnTimer = null;
    }
    realtime.publishOpsEvent('simulator_status', this.getStatus());
    return { running: false };
  }

  public reset(): void {
    this.stop();
    this.riderIds = [];
    this.restaurantIds = [];
    this.customerIds = [];
    this.ordersToSpawn = 0;
    this.spawnedOrders = 0;
    dispatchWorker.reset();
    store.reset();
  }

  public getStatus() {
    return {
      running: this.running,
      spawned_orders: this.spawnedOrders,
      target_orders: this.ordersToSpawn,
      riders: this.riderIds.length,
    };
  }

  private ensureActors(numRiders: number, numRestaurants: number, numCustomers: number): void {
    while (this.restaurantIds.length < numRestaurants) {
      const idx = this.restaurantIds.length;
      const angle = (idx / Math.max(1, numRestaurants)) * Math.PI * 2;
      const radius = 0.008 + (idx % 3) * 0.004;
      const rest = store.createRestaurant({
        name: RESTAURANT_NAMES[idx % RESTAURANT_NAMES.length] + (idx >= RESTAURANT_NAMES.length ? ` #${idx + 1}` : ''),
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius,
        },
      });
      store.createUser({ id: rest.id, role: Role.RESTAURANT, name: rest.name });
      this.restaurantIds.push(rest.id);
    }

    while (this.customerIds.length < numCustomers) {
      const idx = this.customerIds.length;
      const angle = Math.random() * Math.PI * 2;
      const radius = 0.006 + Math.random() * 0.018;
      const cust = store.createCustomer({
        name: `Customer ${idx + 1}`,
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius,
        },
      });
      store.createUser({ id: cust.id, role: Role.CUSTOMER, name: cust.name });
      this.customerIds.push(cust.id);
    }

    while (this.riderIds.length < numRiders) {
      const idx = this.riderIds.length;
      const angle = Math.random() * Math.PI * 2;
      const radius = 0.004 + Math.random() * 0.016;
      const rider = store.createRider({
        name: `Rider ${idx + 1}`,
        capacity: 2,
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius,
        },
        online: true,
        isDemo: true,
      });
      store.createUser({ id: rider.id, role: Role.RIDER, name: rider.name });
      this.riderIds.push(rider.id);
    }
  }

  private spawnOneOrder(): void {
    const restId = this.restaurantIds[Math.floor(Math.random() * this.restaurantIds.length)];
    const custId = this.customerIds[Math.floor(Math.random() * this.customerIds.length)];
    const item = MENU_ITEMS[Math.floor(Math.random() * MENU_ITEMS.length)];

    const { order } = store.createOrder({
      idempotencyKey: `sim_${crypto.randomBytes(6).toString('hex')}`,
      actorId: custId,
      actorRole: Role.CUSTOMER,
      customerId: custId,
      restaurantId: restId,
      items: [{ name: item.name, quantity: 1 + Math.floor(Math.random() * 2), unit_price: item.unit_price }],
      isDemo: true,
    });

    this.spawnedOrders += 1;

    // Simulate payment webhook arriving shortly after order placement
    setTimeout(() => {
      if (!store.orders.has(order.id)) return;
      try {
        store.processPaymentWebhook({
          eventId: `evt_sim_${crypto.randomBytes(5).toString('hex')}`,
          type: 'payment.succeeded',
          orderId: order.id,
          amount: order.total,
          signatureTimestamp: Math.floor(Date.now() / 1000),
        });
      } catch {
        // ignore if reset
      }
    }, 500 + Math.random() * 700);

    // Simulate kitchen marking order READY
    setTimeout(() => {
      const current = store.orders.get(order.id);
      if (!current || current.status !== OrderStatus.ACCEPTED) return;
      try {
        store.transitionOrderStatus({
          orderId: order.id,
          to: OrderStatus.READY,
          actorId: restId,
          actorRole: Role.RESTAURANT,
        });
      } catch {
        // ignore
      }
    }, 2_200 + Math.random() * 2_000);
  }

  private stepSimulation(): void {
    // 1. Riders auto-accept pending offers (90% accept rate to demonstrate real motion + occasional cascade)
    for (const rider of store.riders.values()) {
      const offers = store.getOffersForRider(rider.id, false);
      for (const offer of offers) {
        if (Math.random() < 0.85) {
          try {
            store.acceptOfferAtomic({ riderId: rider.id, offerId: offer.id });
          } catch {
            // already handled
          }
        }
      }

      // 2. Move active riders toward pickup or dropoff
      if (rider.activeOrderIds.length > 0 && rider.location) {
        const activeOrder = store.orders.get(rider.activeOrderIds[0]);
        if (!activeOrder) continue;
        const target =
          activeOrder.status === OrderStatus.PICKED_UP
            ? activeOrder.dropoffLocation
            : activeOrder.pickupLocation;

        const moved = movePointToward(rider.location, target, 120 + Math.random() * 50);
        store.updateRiderLocation({
          riderId: rider.id,
          lat: moved.point.lat,
          lng: moved.point.lng,
          heading: moved.heading,
          speedMps: 9.5,
        });

        if (moved.reached) {
          const targetWasStatus = activeOrder.status;
          for (const ordId of [...rider.activeOrderIds]) {
            const ord = store.orders.get(ordId);
            if (!ord) continue;
            if (ord.status === OrderStatus.READY && targetWasStatus === OrderStatus.READY) {
              try {
                store.transitionOrderStatus({
                  orderId: ord.id,
                  to: OrderStatus.PICKED_UP,
                  actorId: rider.id,
                  actorRole: Role.RIDER,
                });
              } catch {
                // ignore
              }
            } else if (ord.status === OrderStatus.PICKED_UP && targetWasStatus === OrderStatus.PICKED_UP) {
              try {
                store.transitionOrderStatus({
                  orderId: ord.id,
                  to: OrderStatus.DELIVERED,
                  actorId: rider.id,
                  actorRole: Role.RIDER,
                });
              } catch {
                // ignore
              }
            }
          }
        }
      } else if (rider.online && rider.location) {
        // Gentle idle drift around city center so pings stay fresh
        const nextLat = rider.location.lat + (Math.random() - 0.5) * 0.0008;
        const nextLng = rider.location.lng + (Math.random() - 0.5) * 0.0008;
        store.updateRiderLocation({
          riderId: rider.id,
          lat: nextLat,
          lng: nextLng,
          speedMps: 3.0,
        });
      }
    }

    // Stop simulation automatically once all spawned orders are delivered/cancelled
    if (this.spawnedOrders >= this.ordersToSpawn) {
      const hasInFlight = [...store.orders.values()].some(
        (o) => o.status === OrderStatus.READY || o.status === OrderStatus.PICKED_UP
      );
      if (!hasInFlight) {
        this.stop();
      }
    }
  }
}

export const simulator = new LiveSimulatorEngine();
