import crypto from 'node:crypto';
import { config } from './config.ts';
import { realtime } from './realtime.ts';
import { assertValidStatusTransition, getAllowedNextStatuses } from './stateMachine.ts';
import {
  type ActorUser,
  ApiError,
  type Coordinates,
  type CustomerRecord,
  type DelayClassification,
  DelayReason,
  type DispatchOffer,
  DispatchStatus,
  type IdempotencyRecord,
  OfferStatus,
  type OrderItem,
  type OrderRecord,
  OrderStatus,
  type PaymentEventRecord,
  PaymentStatus,
  type RestaurantRecord,
  type RiderRecord,
  Role,
  type SurgeCellSnapshot,
} from './types.ts';
import {
  computeEtaSeconds,
  getCellKey,
  haversineDistanceMeters,
  isValidCoordinates,
  SpatialLocationIndex,
} from './utils/geo.ts';

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function hashPayload(payload: unknown): string {
  const canonical = JSON.stringify(payload, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (value as Record<string, unknown>)[key];
          return acc;
        }, {});
    }
    return value;
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export interface SerializedOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: OrderItem[];
  total: number;
  currency: string;
  status: OrderStatus;
  allowed_next_statuses: OrderStatus[];
  payment_status: PaymentStatus;
  payment_event_id: string | null;
  dispatch_status: DispatchStatus;
  rider_id: string | null;
  current_offer_id: string | null;
  batched_with_order_id: string | null;
  surge_multiplier: number;
  pickup_location: Coordinates;
  dropoff_location: Coordinates;
  rider_location: Coordinates | null;
  eta_seconds: number | null;
  distance_remaining_meters: number | null;
  delay_reason: DelayReason | null;
  delay_notes: string | null;
  dispatch_attempts: number;
  expired_offer_count: number;
  rejected_offer_count: number;
  notes?: string;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  history: OrderRecord['history'];
}

export interface OrderMutationListener {
  onOrderReady: (orderId: string) => void;
  onRiderBecameAvailable: (riderId: string) => void;
  onOfferExpired: (orderId: string, riderId: string) => void;
}

export class TomatoStore {
  public readonly users = new Map<string, ActorUser>();
  public readonly usersByEmail = new Map<string, string>();
  public readonly riders = new Map<string, RiderRecord>();
  public readonly restaurants = new Map<string, RestaurantRecord>();
  public readonly customers = new Map<string, CustomerRecord>();
  public readonly orders = new Map<string, OrderRecord>();
  public readonly offers = new Map<string, DispatchOffer>();
  public readonly offersByRider = new Map<string, Set<string>>();
  public readonly offersByOrder = new Map<string, Set<string>>();
  public readonly paymentEvents = new Map<string, PaymentEventRecord>();
  public readonly idempotencyKeys = new Map<string, IdempotencyRecord>();
  public readonly spatialIndex = new SpatialLocationIndex(config.spatialCellDegrees);

  public totalLocationWrites = 0;
  public totalDispatchesAssigned = 0;
  public totalBatchedAssignments = 0;
  public totalDoubleAssignmentAttemptsBlocked = 0;
  public totalCapacityAttemptsBlocked = 0;
  public totalExpiredOffers = 0;
  public totalLateAcceptsBlocked = 0;
  public totalDuplicateWebhooksBlocked = 0;
  public totalIdempotentOrderReplays = 0;

  private listeners: OrderMutationListener = {
    onOrderReady: () => {},
    onRiderBecameAvailable: () => {},
    onOfferExpired: () => {},
  };

  public setListeners(listeners: OrderMutationListener): void {
    this.listeners = listeners;
  }

  public reset(): void {
    this.users.clear();
    this.usersByEmail.clear();
    this.riders.clear();
    this.restaurants.clear();
    this.customers.clear();
    this.orders.clear();
    this.offers.clear();
    this.offersByRider.clear();
    this.offersByOrder.clear();
    this.paymentEvents.clear();
    this.idempotencyKeys.clear();
    this.spatialIndex.clear();
    this.totalLocationWrites = 0;
    this.totalDispatchesAssigned = 0;
    this.totalBatchedAssignments = 0;
    this.totalDoubleAssignmentAttemptsBlocked = 0;
    this.totalCapacityAttemptsBlocked = 0;
    this.totalExpiredOffers = 0;
    this.totalLateAcceptsBlocked = 0;
    this.totalDuplicateWebhooksBlocked = 0;
    this.totalIdempotentOrderReplays = 0;
  }

  public createUser(params: {
    id?: string;
    role: Role;
    name: string;
    email?: string;
    passwordHash?: string;
  }): ActorUser {
    const id = params.id ?? shortId(params.role.slice(0, 3));
    if (params.email) {
      const normalized = params.email.trim().toLowerCase();
      if (this.usersByEmail.has(normalized)) {
        throw new ApiError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists.');
      }
      this.usersByEmail.set(normalized, id);
    }
    const user: ActorUser = {
      id,
      role: params.role,
      name: params.name,
      email: params.email?.trim().toLowerCase(),
      passwordHash: params.passwordHash,
      createdAt: new Date().toISOString(),
    };
    this.users.set(id, user);
    return user;
  }

  public createRider(params: {
    id?: string;
    name: string;
    capacity: number;
    location?: Coordinates;
    online?: boolean;
    isDemo?: boolean;
  }): RiderRecord {
    const id = params.id ?? shortId('rid');
    const now = Date.now();
    const loc = params.location ?? null;
    const online = params.online ?? loc !== null;
    const rider: RiderRecord = {
      id,
      name: params.name,
      capacity: Math.max(1, Math.min(10, Math.floor(params.capacity))),
      activeOrderIds: [],
      location: loc ? { lat: loc.lat, lng: loc.lng } : null,
      heading: 0,
      speedMps: config.defaultRiderSpeedMps,
      online,
      lastPingAt: online ? now : null,
      totalPings: online ? 1 : 0,
      completedDeliveries: 0,
      cellKey: null,
      isDemo: Boolean(params.isDemo),
      createdAt: new Date(now).toISOString(),
    };
    this.riders.set(id, rider);
    if (rider.online && rider.location) {
      rider.cellKey = this.spatialIndex.upsert(id, rider.location);
    }
    return rider;
  }

  public createRestaurant(params: {
    id?: string;
    name: string;
    location: Coordinates;
    avgPrepMinutes?: number;
  }): RestaurantRecord {
    const id = params.id ?? shortId('rst');
    const restaurant: RestaurantRecord = {
      id,
      name: params.name,
      location: { lat: params.location.lat, lng: params.location.lng },
      avgPrepMinutes: params.avgPrepMinutes ?? 12,
      createdAt: new Date().toISOString(),
    };
    this.restaurants.set(id, restaurant);
    return restaurant;
  }

  public createCustomer(params: { id?: string; name: string; location: Coordinates }): CustomerRecord {
    const id = params.id ?? shortId('cus');
    const customer: CustomerRecord = {
      id,
      name: params.name,
      location: { lat: params.location.lat, lng: params.location.lng },
      createdAt: new Date().toISOString(),
    };
    this.customers.set(id, customer);
    return customer;
  }

  public serializeOrder(order: OrderRecord): SerializedOrder {
    const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : undefined;
    return {
      id: order.id,
      customer_id: order.customerId,
      restaurant_id: order.restaurantId,
      items: order.items,
      total: order.total,
      currency: order.currency,
      status: order.status,
      allowed_next_statuses: getAllowedNextStatuses(order.status),
      payment_status: order.paymentStatus,
      payment_event_id: order.paymentEventId,
      dispatch_status: order.dispatchStatus,
      rider_id: order.assignedRiderId,
      current_offer_id: order.currentOfferId,
      batched_with_order_id: order.batchedWithOrderId,
      surge_multiplier: order.surgeMultiplier,
      pickup_location: order.pickupLocation,
      dropoff_location: order.dropoffLocation,
      rider_location: rider?.location ? { ...rider.location } : null,
      eta_seconds: order.etaSeconds,
      distance_remaining_meters: order.distanceRemainingMeters,
      delay_reason: order.delayReason,
      delay_notes: order.delayNotes,
      dispatch_attempts: order.dispatchAttempts,
      expired_offer_count: order.expiredOfferCount,
      rejected_offer_count: order.rejectedOfferCount,
      ...(order.notes ? { notes: order.notes } : {}),
      created_at: order.createdAt,
      updated_at: order.updatedAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      assigned_at: order.assignedAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
      history: order.history,
    };
  }

  public createOrder(params: {
    idempotencyKey: string;
    actorId: string;
    actorRole: Role;
    customerId: string;
    restaurantId: string;
    items: OrderItem[];
    explicitTotal?: number;
    pickupLocation?: Coordinates;
    dropoffLocation?: Coordinates;
    notes?: string;
    currency?: string;
    isDemo?: boolean;
  }): { order: OrderRecord; replayed: boolean } {
    const trimmedKey = params.idempotencyKey.trim();
    if (!trimmedKey) {
      throw new ApiError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required.');
    }

    const compositeKey = `${params.actorId}::${trimmedKey}`;
    const payloadHash = hashPayload({
      customerId: params.customerId,
      restaurantId: params.restaurantId,
      items: params.items,
      explicitTotal: params.explicitTotal ?? null,
      pickupLocation: params.pickupLocation ?? null,
      dropoffLocation: params.dropoffLocation ?? null,
      notes: params.notes ?? null,
    });

    const existingIdem = this.idempotencyKeys.get(compositeKey);
    if (existingIdem) {
      if (existingIdem.payloadHash !== payloadHash) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'This Idempotency-Key was already used with a different request payload.'
        );
      }
      const existingOrder = this.orders.get(existingIdem.orderId);
      if (existingOrder) {
        this.totalIdempotentOrderReplays += 1;
        return { order: existingOrder, replayed: true };
      }
    }

    const restaurant = this.restaurants.get(params.restaurantId);
    const customer = this.customers.get(params.customerId);

    const pickup: Coordinates = params.pickupLocation
      ? params.pickupLocation
      : restaurant
        ? { ...restaurant.location }
        : { lat: 12.9716, lng: 77.5946 };

    const dropoff: Coordinates = params.dropoffLocation
      ? params.dropoffLocation
      : customer
        ? { ...customer.location }
        : { lat: pickup.lat + 0.012, lng: pickup.lng + 0.01 };

    if (!isValidCoordinates(pickup.lat, pickup.lng) || !isValidCoordinates(dropoff.lat, dropoff.lng)) {
      throw new ApiError(400, 'INVALID_COORDINATES', 'Pickup and dropoff coordinates must be valid lat/lng numbers.');
    }

    const itemsTotal = params.items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0);
    const totalRaw =
      typeof params.explicitTotal === 'number' && Number.isFinite(params.explicitTotal) && params.explicitTotal > 0
        ? params.explicitTotal
        : itemsTotal > 0
          ? itemsTotal
          : 15.0;
    const total = Math.round(totalRaw * 100) / 100;

    const surgeMultiplier = this.getSurgeMultiplierForLocation(pickup);
    const nowIso = new Date().toISOString();
    const orderId = shortId('ord');

    const order: OrderRecord = {
      id: orderId,
      customerId: params.customerId,
      restaurantId: params.restaurantId,
      items: params.items,
      total,
      currency: params.currency ?? 'USD',
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      paymentEventId: null,
      dispatchStatus: DispatchStatus.UNASSIGNED,
      assignedRiderId: null,
      currentOfferId: null,
      batchedWithOrderId: null,
      surgeMultiplier,
      pickupLocation: pickup,
      dropoffLocation: dropoff,
      etaSeconds: null,
      distanceRemainingMeters: Math.round(haversineDistanceMeters(pickup, dropoff) * 1.28),
      delayReason: DelayReason.PAYMENT_PENDING,
      delayNotes: 'Awaiting payment confirmation webhook.',
      notes: params.notes,
      isDemo: Boolean(params.isDemo),
      dispatchAttempts: 0,
      expiredOfferCount: 0,
      rejectedOfferCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      acceptedAt: null,
      readyAt: null,
      assignedAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      history: [
        {
          from: null,
          to: OrderStatus.PLACED,
          at: nowIso,
          actor_id: params.actorId,
          actor_role: params.actorRole,
        },
      ],
    };

    this.orders.set(orderId, order);
    this.idempotencyKeys.set(compositeKey, {
      key: trimmedKey,
      actorId: params.actorId,
      payloadHash,
      orderId,
      createdAt: nowIso,
    });

    const serialized = this.serializeOrder(order);
    realtime.publishOrderEvent(orderId, 'status', {
      order_id: orderId,
      status: order.status,
      dispatch_status: order.dispatchStatus,
      payment_status: order.paymentStatus,
      updated_at: order.updatedAt,
      order: serialized,
    });
    realtime.publishOpsEvent('order_updated', serialized);

    return { order, replayed: false };
  }

  public processPaymentWebhook(params: {
    eventId: string;
    type: string;
    orderId: string;
    amount: number;
    signatureTimestamp: number;
  }): { duplicate: boolean; order: OrderRecord | null; event: PaymentEventRecord } {
    const existing = this.paymentEvents.get(params.eventId);
    if (existing) {
      this.totalDuplicateWebhooksBlocked += 1;
      return {
        duplicate: true,
        order: this.orders.get(existing.orderId) ?? null,
        event: existing,
      };
    }

    const order = this.orders.get(params.orderId);
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${params.orderId}' not found for payment webhook.`);
    }

    const nowIso = new Date().toISOString();
    const record: PaymentEventRecord = {
      id: params.eventId,
      type: params.type,
      orderId: params.orderId,
      amount: params.amount,
      receivedAt: nowIso,
      signatureTimestamp: params.signatureTimestamp,
    };
    this.paymentEvents.set(params.eventId, record);

    if (params.type === 'payment.succeeded') {
      order.paymentStatus = PaymentStatus.SUCCEEDED;
      order.paymentEventId = params.eventId;
      order.updatedAt = nowIso;

      if (order.status === OrderStatus.PLACED) {
        this.transitionOrderStatus({
          orderId: order.id,
          to: OrderStatus.ACCEPTED,
          actorId: params.eventId,
          actorRole: 'webhook',
          reason: `Payment succeeded (${params.eventId})`,
        });
      } else {
        this.publishOrderUpdate(order, 'payment');
      }
    } else if (params.type === 'payment.failed') {
      if (order.paymentStatus !== PaymentStatus.SUCCEEDED) {
        order.paymentStatus = PaymentStatus.FAILED;
        order.updatedAt = nowIso;
        this.publishOrderUpdate(order, 'payment');
      }
    }

    return { duplicate: false, order, event: record };
  }

  public transitionOrderStatus(params: {
    orderId: string;
    to: OrderStatus;
    actorId: string;
    actorRole: Role | 'system' | 'webhook';
    reason?: string;
  }): { order: OrderRecord; idempotent: boolean } {
    const order = this.orders.get(params.orderId);
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${params.orderId}' not found.`);
    }

    const { idempotent } = assertValidStatusTransition({
      from: order.status,
      to: params.to,
      paymentStatus: order.paymentStatus,
      actorRole: params.actorRole,
      hasAssignedRider: order.assignedRiderId !== null,
      isAssignedRider: order.assignedRiderId === params.actorId,
      isRestaurantOwner: order.restaurantId === params.actorId,
      isCustomerOwner: order.customerId === params.actorId,
    });

    if (idempotent) {
      return { order, idempotent: true };
    }

    const from = order.status;
    const nowIso = new Date().toISOString();
    order.status = params.to;
    order.updatedAt = nowIso;
    order.history.push({
      from,
      to: params.to,
      at: nowIso,
      actor_id: params.actorId,
      actor_role: params.actorRole,
      ...(params.reason ? { reason: params.reason } : {}),
    });

    let freedRiderId: string | null = null;

    if (params.to === OrderStatus.ACCEPTED) {
      order.acceptedAt = nowIso;
      order.delayReason = DelayReason.ON_TIME;
      order.delayNotes = 'Order accepted and being prepared by restaurant.';
    } else if (params.to === OrderStatus.READY) {
      order.readyAt = nowIso;
      if (!order.assignedRiderId) {
        order.dispatchStatus = DispatchStatus.SEARCHING;
        order.delayReason = DelayReason.ON_TIME;
        order.delayNotes = 'Order ready; queued for nearest rider dispatch.';
      }
    } else if (params.to === OrderStatus.PICKED_UP) {
      order.pickedUpAt = nowIso;
      order.delayReason = DelayReason.ON_TIME;
      order.delayNotes = 'Rider picked up order and is en route.';
      const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : undefined;
      const eta = computeEtaSeconds({
        riderLocation: rider?.location ?? order.pickupLocation,
        pickupLocation: order.pickupLocation,
        dropoffLocation: order.dropoffLocation,
        pickedUp: true,
        speedMps: rider?.speedMps,
        surgeMultiplier: order.surgeMultiplier,
      });
      order.etaSeconds = eta.etaSeconds;
      order.distanceRemainingMeters = eta.distanceRemainingMeters;
    } else if (params.to === OrderStatus.DELIVERED) {
      order.deliveredAt = nowIso;
      order.dispatchStatus = DispatchStatus.COMPLETED;
      order.etaSeconds = 0;
      order.distanceRemainingMeters = 0;
      order.delayReason = DelayReason.ON_TIME;
      order.delayNotes = 'Order delivered.';
      if (order.assignedRiderId) {
        const rider = this.riders.get(order.assignedRiderId);
        if (rider) {
          rider.activeOrderIds = rider.activeOrderIds.filter((id) => id !== order.id);
          rider.completedDeliveries += 1;
          freedRiderId = rider.id;
          realtime.publishOpsEvent('rider_updated', this.serializeRider(rider));
        }
      }
    } else if (params.to === OrderStatus.CANCELLED) {
      order.cancelledAt = nowIso;
      order.dispatchStatus = DispatchStatus.CANCELLED;
      order.etaSeconds = null;
      order.delayReason = DelayReason.CANCELLED;
      order.delayNotes = params.reason ?? 'Order cancelled.';
      this.cancelPendingOffersForOrder(order.id);
      if (order.assignedRiderId) {
        const rider = this.riders.get(order.assignedRiderId);
        if (rider) {
          rider.activeOrderIds = rider.activeOrderIds.filter((id) => id !== order.id);
          freedRiderId = rider.id;
          realtime.publishOpsEvent('rider_updated', this.serializeRider(rider));
        }
      }
    }

    this.publishOrderUpdate(order, 'status');

    if (params.to === OrderStatus.READY && !order.assignedRiderId) {
      this.listeners.onOrderReady(order.id);
    }
    if (freedRiderId) {
      this.listeners.onRiderBecameAvailable(freedRiderId);
    }

    return { order, idempotent: false };
  }

  public updateRiderLocation(params: {
    riderId: string;
    lat: number;
    lng: number;
    heading?: number;
    speedMps?: number;
    timestampMs?: number;
  }): { rider: RiderRecord; updatedOrders: string[] } {
    if (!isValidCoordinates(params.lat, params.lng)) {
      throw new ApiError(400, 'INVALID_COORDINATES', 'lat must be in [-90, 90] and lng in [-180, 180].');
    }

    const rider = this.riders.get(params.riderId);
    if (!rider) {
      throw new ApiError(404, 'RIDER_NOT_FOUND', `Rider '${params.riderId}' not found.`);
    }

    const now = Date.now();
    const wasOffline = !rider.online;
    const prevLoc = rider.location;
    const prevTime = rider.lastPingAt;

    rider.location = { lat: params.lat, lng: params.lng };
    rider.online = true;
    rider.lastPingAt = now;
    rider.totalPings += 1;

    if (typeof params.heading === 'number' && Number.isFinite(params.heading)) {
      rider.heading = ((params.heading % 360) + 360) % 360;
    }

    if (typeof params.speedMps === 'number' && Number.isFinite(params.speedMps) && params.speedMps >= 0) {
      rider.speedMps = Math.min(35, params.speedMps);
    } else if (prevLoc && prevTime && now > prevTime) {
      const dist = haversineDistanceMeters(prevLoc, rider.location);
      const dtSec = Math.max(0.5, (now - prevTime) / 1000);
      const estimated = dist / dtSec;
      if (estimated >= 0.5 && estimated <= 30) {
        rider.speedMps = Math.round(estimated * 100) / 100;
      }
    }

    rider.cellKey = this.spatialIndex.upsert(rider.id, rider.location);
    this.totalLocationWrites += 1;

    const updatedOrders: string[] = [];
    for (const orderId of rider.activeOrderIds) {
      const order = this.orders.get(orderId);
      if (!order || order.status === OrderStatus.DELIVERED || order.status === OrderStatus.CANCELLED) {
        continue;
      }
      const eta = computeEtaSeconds({
        riderLocation: rider.location,
        pickupLocation: order.pickupLocation,
        dropoffLocation: order.dropoffLocation,
        pickedUp: order.status === OrderStatus.PICKED_UP,
        speedMps: rider.speedMps,
        surgeMultiplier: order.surgeMultiplier,
        isBatched: order.batchedWithOrderId !== null,
      });
      order.etaSeconds = eta.etaSeconds;
      order.distanceRemainingMeters = eta.distanceRemainingMeters;
      order.updatedAt = new Date(now).toISOString();
      updatedOrders.push(orderId);

      realtime.publishOrderEvent(orderId, 'location', {
        order_id: orderId,
        rider_id: rider.id,
        location: rider.location,
        heading: rider.heading,
        speed_mps: rider.speedMps,
        eta_seconds: order.etaSeconds,
        distance_remaining_meters: order.distanceRemainingMeters,
        status: order.status,
        at: order.updatedAt,
      });
    }

    realtime.publishOpsEvent('rider_updated', this.serializeRider(rider));

    if (wasOffline && rider.activeOrderIds.length < rider.capacity) {
      this.listeners.onRiderBecameAvailable(rider.id);
    }

    return { rider, updatedOrders };
  }

  public getOffersForRider(riderId: string, includeHistory = false): DispatchOffer[] {
    const ids = this.offersByRider.get(riderId);
    if (!ids) return [];
    const now = Date.now();
    const list: DispatchOffer[] = [];
    for (const id of ids) {
      const offer = this.offers.get(id);
      if (!offer) continue;
      if (offer.status === OfferStatus.PENDING && now >= offer.expiresAt) {
        this.expireOfferInternal(offer, now);
      }
      if (includeHistory || offer.status === OfferStatus.PENDING) {
        list.push(offer);
      }
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  public createOfferAtomic(params: {
    orderId: string;
    riderId: string;
    distanceMeters: number;
    isBatched: boolean;
  }): DispatchOffer | null {
    const order = this.orders.get(params.orderId);
    const rider = this.riders.get(params.riderId);
    if (!order || !rider) return null;

    // Hard invariants before creating an offer
    if (order.status !== OrderStatus.READY) return null;
    if (order.assignedRiderId !== null) return null;
    if (order.currentOfferId !== null) {
      const existing = this.offers.get(order.currentOfferId);
      if (existing && existing.status === OfferStatus.PENDING && Date.now() < existing.expiresAt) {
        return null;
      }
    }
    if (!rider.online) return null;
    if (rider.activeOrderIds.length >= rider.capacity) return null;

    // Avoid offering a second simultaneous pending offer to a rider with only 1 remaining slot
    const remainingSlots = rider.capacity - rider.activeOrderIds.length;
    const pendingForRider = this.getOffersForRider(rider.id, false).length;
    if (pendingForRider >= remainingSlots) return null;

    const now = Date.now();
    const eta = computeEtaSeconds({
      riderLocation: rider.location,
      pickupLocation: order.pickupLocation,
      dropoffLocation: order.dropoffLocation,
      pickedUp: false,
      speedMps: rider.speedMps,
      surgeMultiplier: order.surgeMultiplier,
      isBatched: params.isBatched,
    });

    const offer: DispatchOffer = {
      id: shortId('off'),
      orderId: order.id,
      riderId: rider.id,
      status: OfferStatus.PENDING,
      isBatched: params.isBatched,
      distanceMeters: Math.round(params.distanceMeters),
      estimatedEtaSeconds: eta.etaSeconds,
      surgeMultiplier: order.surgeMultiplier,
      createdAt: now,
      expiresAt: now + config.offerTimeoutMs,
      respondedAt: null,
    };

    this.offers.set(offer.id, offer);
    if (!this.offersByRider.has(rider.id)) this.offersByRider.set(rider.id, new Set());
    this.offersByRider.get(rider.id)!.add(offer.id);
    if (!this.offersByOrder.has(order.id)) this.offersByOrder.set(order.id, new Set());
    this.offersByOrder.get(order.id)!.add(offer.id);

    order.currentOfferId = offer.id;
    order.dispatchStatus = DispatchStatus.OFFERED;
    order.dispatchAttempts += 1;
    order.updatedAt = new Date(now).toISOString();

    this.publishOrderUpdate(order, 'dispatch');
    realtime.publishOpsEvent('offer_updated', this.serializeOffer(offer));
    return offer;
  }

  /**
   * Synchronous critical section: Node.js guarantees no preemption inside this function.
   * Enforces:
   * - Never two riders assigned to one order
   * - Never more active orders than rider.capacity
   * - Never accept an expired offer (late accept rejected with 409 OFFER_EXPIRED)
   */
  public acceptOfferAtomic(params: {
    riderId: string;
    offerId: string;
  }): { order: OrderRecord; offer: DispatchOffer; rider: RiderRecord; idempotent: boolean } {
    const now = Date.now();
    const offer = this.offers.get(params.offerId);
    if (!offer) {
      throw new ApiError(404, 'OFFER_NOT_FOUND', `Offer '${params.offerId}' not found.`);
    }
    if (offer.riderId !== params.riderId) {
      throw new ApiError(403, 'OFFER_NOT_YOURS', 'This dispatch offer belongs to a different rider.');
    }

    const order = this.orders.get(offer.orderId);
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${offer.orderId}' not found.`);
    }

    const rider = this.riders.get(params.riderId);
    if (!rider) {
      throw new ApiError(404, 'RIDER_NOT_FOUND', `Rider '${params.riderId}' not found.`);
    }

    // Idempotent repeat if this exact rider already accepted this offer
    if (offer.status === OfferStatus.ACCEPTED && order.assignedRiderId === rider.id) {
      return { order, offer, rider, idempotent: true };
    }

    // Late accept guard
    if (offer.status === OfferStatus.EXPIRED || (offer.status === OfferStatus.PENDING && now >= offer.expiresAt)) {
      if (offer.status === OfferStatus.PENDING) {
        this.expireOfferInternal(offer, now);
      }
      this.totalLateAcceptsBlocked += 1;
      throw new ApiError(
        409,
        'OFFER_EXPIRED',
        'Dispatch offer expired after the acceptance window closed.'
      );
    }

    if (offer.status === OfferStatus.REJECTED) {
      throw new ApiError(409, 'OFFER_REJECTED', 'This dispatch offer was already rejected.');
    }

    if (offer.status === OfferStatus.CANCELLED || order.assignedRiderId !== null) {
      this.totalDoubleAssignmentAttemptsBlocked += 1;
      throw new ApiError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order has already been assigned to another rider or cancelled.'
      );
    }

    if (order.status !== OrderStatus.READY) {
      throw new ApiError(
        409,
        'ORDER_NOT_READY',
        `Cannot accept offer while order is in status ${order.status}.`
      );
    }

    if (!rider.online) {
      throw new ApiError(409, 'RIDER_OFFLINE', 'Rider is offline. Send a location ping before accepting offers.');
    }

    if (rider.activeOrderIds.length >= rider.capacity) {
      this.totalCapacityAttemptsBlocked += 1;
      throw new ApiError(
        409,
        'RIDER_AT_CAPACITY',
        `Rider '${rider.id}' is already at maximum capacity (${rider.capacity}).`
      );
    }

    // Atomic commit
    offer.status = OfferStatus.ACCEPTED;
    offer.respondedAt = now;

    // Track batching if rider already carries an active order
    if (rider.activeOrderIds.length > 0) {
      order.batchedWithOrderId = rider.activeOrderIds[0];
      this.totalBatchedAssignments += 1;
    }

    order.assignedRiderId = rider.id;
    order.currentOfferId = offer.id;
    order.dispatchStatus = DispatchStatus.ASSIGNED;
    order.assignedAt = new Date(now).toISOString();
    order.updatedAt = order.assignedAt;
    order.etaSeconds = offer.estimatedEtaSeconds;
    order.delayReason = DelayReason.ON_TIME;
    order.delayNotes = `Assigned to rider ${rider.id}${order.batchedWithOrderId ? ' (batched route)' : ''}.`;

    rider.activeOrderIds.push(order.id);
    this.totalDispatchesAssigned += 1;

    // Cancel any other pending offers for this order
    this.cancelPendingOffersForOrder(order.id, offer.id);

    this.publishOrderUpdate(order, 'dispatch');
    realtime.publishOpsEvent('rider_updated', this.serializeRider(rider));
    realtime.publishOpsEvent('offer_updated', this.serializeOffer(offer));

    return { order, offer, rider, idempotent: false };
  }

  public rejectOffer(params: { riderId: string; offerId: string }): DispatchOffer {
    const now = Date.now();
    const offer = this.offers.get(params.offerId);
    if (!offer) {
      throw new ApiError(404, 'OFFER_NOT_FOUND', `Offer '${params.offerId}' not found.`);
    }
    if (offer.riderId !== params.riderId) {
      throw new ApiError(403, 'OFFER_NOT_YOURS', 'This dispatch offer belongs to a different rider.');
    }
    if (offer.status !== OfferStatus.PENDING) {
      throw new ApiError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}.`);
    }

    offer.status = OfferStatus.REJECTED;
    offer.respondedAt = now;

    const order = this.orders.get(offer.orderId);
    if (order && order.currentOfferId === offer.id) {
      order.currentOfferId = null;
      order.rejectedOfferCount += 1;
      order.dispatchStatus = DispatchStatus.SEARCHING;
      order.updatedAt = new Date(now).toISOString();
      this.publishOrderUpdate(order, 'dispatch');
      this.listeners.onOfferExpired(order.id, offer.riderId);
    }
    realtime.publishOpsEvent('offer_updated', this.serializeOffer(offer));
    return offer;
  }

  public sweepExpiredOffers(now = Date.now()): number {
    let expiredCount = 0;
    for (const offer of this.offers.values()) {
      if (offer.status === OfferStatus.PENDING && now >= offer.expiresAt) {
        this.expireOfferInternal(offer, now);
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  private expireOfferInternal(offer: DispatchOffer, now: number): void {
    if (offer.status !== OfferStatus.PENDING) return;
    offer.status = OfferStatus.EXPIRED;
    offer.respondedAt = now;
    this.totalExpiredOffers += 1;

    const order = this.orders.get(offer.orderId);
    if (order && order.currentOfferId === offer.id && order.assignedRiderId === null) {
      order.currentOfferId = null;
      order.expiredOfferCount += 1;
      order.dispatchStatus = DispatchStatus.SEARCHING;
      order.updatedAt = new Date(now).toISOString();
      this.publishOrderUpdate(order, 'dispatch');
      this.listeners.onOfferExpired(order.id, offer.riderId);
    }
    realtime.publishOpsEvent('offer_updated', this.serializeOffer(offer));
  }

  public cancelPendingOffersForOrder(orderId: string, exceptOfferId?: string): void {
    const ids = this.offersByOrder.get(orderId);
    if (!ids) return;
    const now = Date.now();
    for (const id of ids) {
      if (id === exceptOfferId) continue;
      const offer = this.offers.get(id);
      if (offer && offer.status === OfferStatus.PENDING) {
        offer.status = OfferStatus.CANCELLED;
        offer.respondedAt = now;
        realtime.publishOpsEvent('offer_updated', this.serializeOffer(offer));
      }
    }
  }

  public sweepOfflineRiders(now = Date.now()): string[] {
    const wentOffline: string[] = [];
    for (const rider of this.riders.values()) {
      if (rider.online && rider.lastPingAt !== null && now - rider.lastPingAt > config.riderOfflineMs) {
        rider.online = false;
        rider.cellKey = null;
        this.spatialIndex.remove(rider.id);
        wentOffline.push(rider.id);

        // Update delay notes for any active orders assigned to this silent rider
        for (const orderId of rider.activeOrderIds) {
          const order = this.orders.get(orderId);
          if (order && order.status !== OrderStatus.DELIVERED && order.status !== OrderStatus.CANCELLED) {
            order.delayReason = DelayReason.RIDER_OFFLINE_OR_SILENT;
            order.delayNotes = `Assigned rider ${rider.id} has been silent for >${Math.round(
              config.riderOfflineMs / 1000
            )}s.`;
            order.updatedAt = new Date(now).toISOString();
            this.publishOrderUpdate(order, 'delay');
          }
        }
        realtime.publishOpsEvent('rider_updated', this.serializeRider(rider));
      }
    }
    return wentOffline;
  }

  public getSurgeSnapshots(): SurgeCellSnapshot[] {
    const activeOrdersByCell = new Map<string, number>();
    for (const order of this.orders.values()) {
      if (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.CANCELLED) continue;
      if (order.assignedRiderId !== null) continue;
      const key = getCellKey(order.pickupLocation, config.spatialCellDegrees);
      activeOrdersByCell.set(key, (activeOrdersByCell.get(key) ?? 0) + 1);
    }
    return this.spatialIndex.computeSurgeSnapshots(activeOrdersByCell, this.riders);
  }

  public getSurgeMultiplierForLocation(loc: Coordinates): number {
    const key = getCellKey(loc, config.spatialCellDegrees);
    const snap = this.getSurgeSnapshots().find((s) => s.cellKey === key);
    return snap?.surgeMultiplier ?? 1.0;
  }

  public classifyDelay(orderId: string): DelayClassification {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found.`);
    }

    const now = Date.now();
    const createdMs = Date.parse(order.createdAt);
    const acceptedMs = order.acceptedAt ? Date.parse(order.acceptedAt) : null;
    const readyMs = order.readyAt ? Date.parse(order.readyAt) : null;
    const assignedMs = order.assignedAt ? Date.parse(order.assignedAt) : null;
    const pickedUpMs = order.pickedUpAt ? Date.parse(order.pickedUpAt) : null;
    const endMs = order.deliveredAt
      ? Date.parse(order.deliveredAt)
      : order.cancelledAt
        ? Date.parse(order.cancelledAt)
        : now;

    const elapsedSeconds = Math.max(0, Math.round((endMs - createdMs) / 1000));
    const prepSeconds =
      acceptedMs !== null
        ? Math.max(0, Math.round(((readyMs ?? now) - acceptedMs) / 1000))
        : null;
    const dispatchWaitSeconds =
      readyMs !== null
        ? Math.max(0, Math.round(((assignedMs ?? now) - readyMs) / 1000))
        : null;
    const transitSeconds =
      pickedUpMs !== null
        ? Math.max(0, Math.round((endMs - pickedUpMs) / 1000))
        : null;

    const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : undefined;
    const riderSilentSec =
      rider && rider.lastPingAt !== null ? Math.round((now - rider.lastPingAt) / 1000) : null;

    let reason = DelayReason.ON_TIME;
    let isDelayed = false;
    let severity: DelayClassification['severity'] = 'none';
    let explanation = 'Order is progressing within expected SLAs.';
    let action = 'No action required.';

    if (order.status === OrderStatus.CANCELLED) {
      reason = DelayReason.CANCELLED;
      explanation = `Order was cancelled at ${order.cancelledAt ?? order.updatedAt}.`;
      action = 'Verify refund status if payment succeeded.';
    } else if (order.status === OrderStatus.PLACED && order.paymentStatus !== PaymentStatus.SUCCEEDED) {
      reason = DelayReason.PAYMENT_PENDING;
      isDelayed = elapsedSeconds > 180;
      severity = isDelayed ? 'medium' : 'none';
      explanation = `Payment status is ${order.paymentStatus}; order cannot be accepted until payment succeeds.`;
      action = 'Await signed payment.succeeded webhook or prompt customer to retry payment.';
    } else if (
      rider &&
      order.status !== OrderStatus.DELIVERED &&
      (!rider.online || (riderSilentSec !== null && riderSilentSec > config.riderOfflineMs / 1000))
    ) {
      reason = DelayReason.RIDER_OFFLINE_OR_SILENT;
      isDelayed = true;
      severity = 'high';
      explanation = `Assigned rider ${rider.id} has been offline/silent for ${riderSilentSec ?? 'unknown'}s.`;
      action = 'Contact rider or reassign order to another nearby online rider.';
    } else if (order.status === OrderStatus.READY && !order.assignedRiderId && order.expiredOfferCount >= 2) {
      reason = DelayReason.OFFER_TIMEOUT_CASCADE;
      isDelayed = true;
      severity = 'high';
      explanation = `${order.expiredOfferCount} dispatch offers timed out without acceptance (rejected: ${order.rejectedOfferCount}).`;
      action = 'Expand dispatch radius and apply surge incentive for nearby riders.';
    } else if (
      order.status === OrderStatus.READY &&
      !order.assignedRiderId &&
      order.dispatchStatus === DispatchStatus.WAITING_FOR_RIDER
    ) {
      reason = DelayReason.NO_RIDER_AVAILABLE;
      isDelayed = true;
      severity = order.surgeMultiplier >= 1.5 ? 'high' : 'medium';
      explanation = `No online rider with available capacity found inside ${Math.round(
        config.dispatchMaxRadiusMeters / 1000
      )}km radius.`;
      action = 'Monitor incoming riders; auto-retry triggers when any rider becomes free.';
    } else if (
      order.status === OrderStatus.ACCEPTED &&
      prepSeconds !== null &&
      prepSeconds * 1000 > config.prepDelayThresholdMs
    ) {
      reason = DelayReason.RESTAURANT_PREP_DELAY;
      isDelayed = true;
      severity = prepSeconds > 1500 ? 'high' : 'medium';
      explanation = `Restaurant prep has taken ${Math.round(prepSeconds / 60)} min (threshold ${Math.round(
        config.prepDelayThresholdMs / 60_000
      )} min).`;
      action = 'Ping restaurant kitchen for updated ready time.';
    } else if (
      order.surgeMultiplier >= 1.4 &&
      dispatchWaitSeconds !== null &&
      dispatchWaitSeconds > 60
    ) {
      reason = DelayReason.HIGH_SURGE_DEMAND;
      isDelayed = true;
      severity = 'medium';
      explanation = `Zone surge multiplier is ${order.surgeMultiplier}x, delaying rider matching (${dispatchWaitSeconds}s wait).`;
      action = 'Rebalance riders toward this high-demand spatial cell.';
    } else if (
      order.status === OrderStatus.PICKED_UP &&
      transitSeconds !== null &&
      transitSeconds > 1800
    ) {
      reason = DelayReason.TRANSIT_SLOWDOWN;
      isDelayed = true;
      severity = 'medium';
      explanation = `Order has been in transit for ${Math.round(transitSeconds / 60)} min.`;
      action = 'Check rider route progress and notify customer of revised ETA.';
    }

    order.delayReason = reason;
    order.delayNotes = explanation;

    return {
      order_id: order.id,
      status: order.status,
      delay_reason: reason,
      is_delayed: isDelayed,
      severity,
      elapsed_seconds: elapsedSeconds,
      prep_seconds: prepSeconds,
      dispatch_wait_seconds: dispatchWaitSeconds,
      transit_seconds: transitSeconds,
      expired_offers: order.expiredOfferCount,
      surge_multiplier: order.surgeMultiplier,
      explanation,
      recommended_action: action,
    };
  }

  public serializeRider(rider: RiderRecord) {
    const pendingOffers = this.getOffersForRider(rider.id, false);
    return {
      id: rider.id,
      name: rider.name,
      capacity: rider.capacity,
      active_order_ids: rider.activeOrderIds,
      active_load: rider.activeOrderIds.length,
      available_capacity: Math.max(0, rider.capacity - rider.activeOrderIds.length),
      pending_offers: pendingOffers.length,
      location: rider.location,
      heading: rider.heading,
      speed_mps: rider.speedMps,
      online: rider.online,
      last_ping_at: rider.lastPingAt ? new Date(rider.lastPingAt).toISOString() : null,
      seconds_since_ping: rider.lastPingAt ? Math.round((Date.now() - rider.lastPingAt) / 1000) : null,
      total_pings: rider.totalPings,
      completed_deliveries: rider.completedDeliveries,
      cell_key: rider.cellKey,
    };
  }

  public serializeOffer(offer: DispatchOffer) {
    return {
      offer_id: offer.id,
      order_id: offer.orderId,
      rider_id: offer.riderId,
      status: offer.status,
      is_batched: offer.isBatched,
      distance_meters: offer.distanceMeters,
      estimated_eta_seconds: offer.estimatedEtaSeconds,
      surge_multiplier: offer.surgeMultiplier,
      created_at: new Date(offer.createdAt).toISOString(),
      expires_at: new Date(offer.expiresAt).toISOString(),
      seconds_remaining:
        offer.status === OfferStatus.PENDING
          ? Math.max(0, Math.round((offer.expiresAt - Date.now()) / 1000))
          : 0,
    };
  }

  public verifyInvariants(): {
    ok: boolean;
    doubleAssignments: string[];
    capacityViolations: string[];
  } {
    const orderToRiders = new Map<string, string[]>();
    const capacityViolations: string[] = [];

    for (const rider of this.riders.values()) {
      if (rider.activeOrderIds.length > rider.capacity) {
        capacityViolations.push(rider.id);
      }
      for (const orderId of rider.activeOrderIds) {
        const list = orderToRiders.get(orderId) ?? [];
        list.push(rider.id);
        orderToRiders.set(orderId, list);
      }
    }

    const doubleAssignments: string[] = [];
    for (const [orderId, riderIds] of orderToRiders.entries()) {
      if (riderIds.length > 1) {
        doubleAssignments.push(orderId);
      }
    }

    return {
      ok: doubleAssignments.length === 0 && capacityViolations.length === 0,
      doubleAssignments,
      capacityViolations,
    };
  }

  public publishOrderUpdate(order: OrderRecord, event: string): void {
    const serialized = this.serializeOrder(order);
    realtime.publishOrderEvent(order.id, event, {
      order_id: order.id,
      status: order.status,
      dispatch_status: order.dispatchStatus,
      payment_status: order.paymentStatus,
      rider_id: order.assignedRiderId,
      eta_seconds: order.etaSeconds,
      distance_remaining_meters: order.distanceRemainingMeters,
      delay_reason: order.delayReason,
      updated_at: order.updatedAt,
      order: serialized,
    });
    realtime.publishOpsEvent('order_updated', serialized);
  }
}

export const store = new TomatoStore();
