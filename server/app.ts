import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { askSupportWithTools, classifyOrderDelaysForOps } from './aiSupport.ts';
import {
  type AuthedRequest,
  hashPassword,
  requireAuth,
  requireRole,
  signJwt,
  signWebhookPayload,
  verifyPassword,
  verifyWebhookSignature,
} from './auth.ts';
import { config } from './config.ts';
import { openApiSpec, renderDocsHtml } from './openapi.ts';
import { dispatchWorker } from './queue.ts';
import { createRateLimiter } from './rateLimit.ts';
import { realtime } from './realtime.ts';
import { simulator } from './simulatorEngine.ts';
import { store } from './store.ts';
import { ApiError, type Coordinates, type OrderItem, OrderStatus, Role } from './types.ts';
import { isValidCoordinates } from './utils/geo.ts';

function normalizeOrderItems(raw: unknown): OrderItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [{ name: 'Standard Meal', quantity: 1, unit_price: 15.0 }];
  }
  const normalized: OrderItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Each order item must be an object.');
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Menu Item';
    const quantityRaw = obj.quantity ?? obj.qty ?? 1;
    const quantity = typeof quantityRaw === 'number' && Number.isFinite(quantityRaw) && quantityRaw > 0
      ? Math.floor(quantityRaw)
      : 1;
    const priceRaw = obj.unit_price ?? obj.price ?? 10.0;
    const unit_price = typeof priceRaw === 'number' && Number.isFinite(priceRaw) && priceRaw >= 0
      ? priceRaw
      : 10.0;
    normalized.push({ name, quantity, unit_price });
  }
  return normalized;
}

function parseCoords(raw: unknown): Coordinates | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.lat === undefined && obj.lng === undefined) return undefined;
  if (!isValidCoordinates(obj.lat, obj.lng)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Coordinates must include numeric lat [-90..90] and lng [-180..180].');
  }
  return { lat: obj.lat as number, lng: obj.lng as number };
}

function getOpsSnapshot() {
  const orders = [...store.orders.values()]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 120)
    .map((o) => store.serializeOrder(o));

  const riders = [...store.riders.values()].map((r) => store.serializeRider(r));
  const restaurants = [...store.restaurants.values()].map((r) => ({
    id: r.id,
    name: r.name,
    location: r.location,
  }));
  const pendingOffers = [...store.offers.values()]
    .filter((o) => o.status === 'PENDING')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 40)
    .map((o) => store.serializeOffer(o));

  const statusCounts: Record<string, number> = {};
  for (const order of store.orders.values()) {
    statusCounts[order.status] = (statusCounts[order.status] ?? 0) + 1;
  }

  const onlineRiders = riders.filter((r) => r.online).length;
  const activeRiders = riders.filter((r) => r.online && r.active_load > 0).length;
  const invariants = store.verifyInvariants();

  return {
    generated_at: new Date().toISOString(),
    metrics: {
      total_orders: store.orders.size,
      status_counts: statusCounts,
      total_riders: riders.length,
      online_riders: onlineRiders,
      active_riders: activeRiders,
      offline_riders: riders.length - onlineRiders,
      pending_offers: pendingOffers.length,
      queue: dispatchWorker.getStats(),
      spatial_cells: store.spatialIndex.getActiveCellCount(),
      location_writes: store.totalLocationWrites,
      dispatches_assigned: store.totalDispatchesAssigned,
      batched_assignments: store.totalBatchedAssignments,
      double_assignment_blocked: store.totalDoubleAssignmentAttemptsBlocked,
      capacity_overflow_blocked: store.totalCapacityAttemptsBlocked,
      expired_offers: store.totalExpiredOffers,
      late_accepts_blocked: store.totalLateAcceptsBlocked,
      duplicate_webhooks_blocked: store.totalDuplicateWebhooksBlocked,
      idempotent_order_replays: store.totalIdempotentOrderReplays,
      sse: realtime.getStats(),
      invariants,
    },
    surge_cells: store.getSurgeSnapshots().slice(0, 12),
    simulator: simulator.getStatus(),
    restaurants,
    riders,
    orders,
    pending_offers: pendingOffers,
  };
}

export function createApp() {
  const app = express();
  app.set('trust proxy', true);

  // Capture raw body for exact HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as AuthedRequest).rawBody = Buffer.from(buf);
      },
    })
  );

  // Per-actor sliding-window rate limiter (generous burst limits for 300-order / 100-rider concurrency tests)
  const generalLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 3000, keyPrefix: 'gen' });
  const pingLimiter = createRateLimiter({ windowMs: 10_000, maxRequests: 1000, keyPrefix: 'ping' });
  const aiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 60, keyPrefix: 'ai' });

  app.use('/api/orders', generalLimiter);
  app.use('/api/auth', generalLimiter);
  app.use('/api/riders', pingLimiter);
  app.use('/api/support', aiLimiter);

  // Health check
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'tomato-live',
      eval_hooks_enabled: config.enableEvalHooks,
      queue: dispatchWorker.getStats(),
      invariants: store.verifyInvariants(),
    });
  });

  // OpenAPI 3.1 JSON & Docs UI
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });

  app.get('/docs', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderDocsHtml());
  });

  // ==========================================
  // M1: Auth & Roles (JWT)
  // ==========================================
  app.post('/api/auth/register', (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body as Record<string, unknown>;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const roleRaw = typeof body.role === 'string' ? body.role.trim().toLowerCase() : '';

      if (!email || !email.includes('@')) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'A valid email address is required.');
      }
      if (password.length < 6) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Password must be at least 6 characters.');
      }
      if (!name) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Name is required.');
      }
      if (!Object.values(Role).includes(roleRaw as Role)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `Invalid role. Must be one of: ${Object.values(Role).join(', ')}.`
        );
      }
      const role = roleRaw as Role;
      const coords = parseCoords({ lat: body.lat, lng: body.lng }) ?? { lat: 12.9716, lng: 77.5946 };

      const user = store.createUser({
        email,
        passwordHash: hashPassword(password),
        name,
        role,
      });

      if (role === Role.RIDER) {
        const cap = typeof body.capacity === 'number' && Number.isFinite(body.capacity) ? body.capacity : 2;
        store.createRider({ id: user.id, name, capacity: cap, location: coords, online: true });
      } else if (role === Role.RESTAURANT) {
        store.createRestaurant({ id: user.id, name, location: coords });
      } else if (role === Role.CUSTOMER) {
        store.createCustomer({ id: user.id, name, location: coords });
      }

      const token = signJwt({ sub: user.id, role: user.role, name: user.name });
      res.status(201).json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body as Record<string, unknown>;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || !password) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Email and password are required.');
      }
      const userId = store.usersByEmail.get(email);
      const user = userId ? store.users.get(userId) : undefined;
      if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }
      const token = signJwt({ sub: user.id, role: user.role, name: user.name });
      res.json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
    res.json({ user: req.auth });
  });

  // ==========================================
  // Automated Eval Test Hook (exact contract)
  // ==========================================
  app.post('/api/eval/actors', (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!config.enableEvalHooks) {
        throw new ApiError(
          403,
          'EVAL_HOOKS_DISABLED',
          'Evaluation hook endpoint is disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const riderCount = Math.max(0, Math.min(500, Number(body.riders ?? 1) || 0));
      const restaurantCount = Math.max(0, Math.min(200, Number(body.restaurants ?? 1) || 0));
      const customerCount = Math.max(0, Math.min(500, Number(body.customers ?? 1) || 0));
      const riderCapacity = Math.max(1, Math.min(10, Number(body.rider_capacity ?? 2) || 2));

      const nearRaw = body.near as Record<string, unknown> | undefined;
      const near: Coordinates =
        nearRaw && isValidCoordinates(nearRaw.lat, nearRaw.lng)
          ? { lat: nearRaw.lat as number, lng: nearRaw.lng as number }
          : { lat: 12.9716, lng: 77.5946 };

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      for (let i = 0; i < riderCount; i++) {
        const angle = (i / Math.max(1, riderCount)) * Math.PI * 2;
        const offset = 0.0005 + (i % 5) * 0.0004;
        const rider = store.createRider({
          name: `Eval Rider ${i + 1}`,
          capacity: riderCapacity,
          location: {
            lat: near.lat + Math.sin(angle) * offset,
            lng: near.lng + Math.cos(angle) * offset,
          },
          online: true,
        });
        store.createUser({ id: rider.id, role: Role.RIDER, name: rider.name });
        riders.push({
          id: rider.id,
          token: signJwt({ sub: rider.id, role: Role.RIDER, name: rider.name }),
          capacity: rider.capacity,
        });
      }

      const restaurants: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < restaurantCount; i++) {
        const restaurant = store.createRestaurant({
          name: `Eval Restaurant ${i + 1}`,
          location: {
            lat: near.lat + (i % 3) * 0.0003,
            lng: near.lng + (i % 3) * 0.0003,
          },
        });
        store.createUser({ id: restaurant.id, role: Role.RESTAURANT, name: restaurant.name });
        restaurants.push({
          id: restaurant.id,
          token: signJwt({ sub: restaurant.id, role: Role.RESTAURANT, name: restaurant.name }),
        });
      }

      const customers: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < customerCount; i++) {
        const customer = store.createCustomer({
          name: `Eval Customer ${i + 1}`,
          location: {
            lat: near.lat + 0.008 + (i % 4) * 0.001,
            lng: near.lng + 0.008 + (i % 4) * 0.001,
          },
        });
        store.createUser({ id: customer.id, role: Role.CUSTOMER, name: customer.name });
        customers.push({
          id: customer.id,
          token: signJwt({ sub: customer.id, role: Role.CUSTOMER, name: customer.name }),
        });
      }

      res.status(200).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // M2: Orders & State Machine (Idempotent)
  // ==========================================
  app.post(
    '/api/orders',
    requireAuth,
    requireRole(Role.CUSTOMER, Role.ADMIN),
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const idemKey = req.header('Idempotency-Key') || req.header('idempotency-key') || '';
        if (!idemKey.trim()) {
          throw new ApiError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required.');
        }

        const body = (req.body ?? {}) as Record<string, unknown>;
        const restaurantId =
          typeof body.restaurant_id === 'string' && body.restaurant_id.trim()
            ? body.restaurant_id.trim()
            : typeof body.restaurantId === 'string' && body.restaurantId.trim()
              ? body.restaurantId.trim()
              : '';

        if (!restaurantId) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'restaurant_id is required.');
        }

        const customerId =
          req.auth!.role === Role.CUSTOMER
            ? req.auth!.sub
            : typeof body.customer_id === 'string' && body.customer_id.trim()
              ? body.customer_id.trim()
              : req.auth!.sub;

        const items = normalizeOrderItems(body.items);
        const explicitTotalRaw = body.total ?? body.amount;
        const explicitTotal =
          typeof explicitTotalRaw === 'number' && Number.isFinite(explicitTotalRaw)
            ? explicitTotalRaw
            : undefined;

        const pickupLocation =
          parseCoords(body.pickup_location) ?? parseCoords(body.pickup);
        const dropoffLocation =
          parseCoords(body.dropoff_location) ??
          parseCoords(body.dropoff) ??
          parseCoords(body.delivery_location);

        const { order, replayed } = store.createOrder({
          idempotencyKey: idemKey,
          actorId: req.auth!.sub,
          actorRole: req.auth!.role,
          customerId,
          restaurantId,
          items,
          explicitTotal,
          pickupLocation,
          dropoffLocation,
          notes: typeof body.notes === 'string' ? body.notes.slice(0, 500) : undefined,
        });

        if (replayed) {
          res.setHeader('X-Idempotent-Replay', 'true');
        }
        res.status(replayed ? 200 : 201).json(store.serializeOrder(order));
      } catch (err) {
        next(err);
      }
    }
  );

  app.get('/api/orders', requireAuth, (req: AuthedRequest, res: Response) => {
    const auth = req.auth!;
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : null;
    const list = [...store.orders.values()]
      .filter((o) => {
        if (statusFilter && o.status !== statusFilter) return false;
        if (auth.role === Role.ADMIN) return true;
        if (auth.role === Role.CUSTOMER) return o.customerId === auth.sub;
        if (auth.role === Role.RESTAURANT) return o.restaurantId === auth.sub;
        if (auth.role === Role.RIDER) return o.assignedRiderId === auth.sub;
        return false;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((o) => store.serializeOrder(o));

    res.json({ orders: list });
  });

  app.get('/api/orders/:id', requireAuth, (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found.`);
      }

      const auth = req.auth!;
      const allowed =
        auth.role === Role.ADMIN ||
        (auth.role === Role.CUSTOMER && order.customerId === auth.sub) ||
        (auth.role === Role.RESTAURANT && order.restaurantId === auth.sub) ||
        (auth.role === Role.RIDER &&
          (order.assignedRiderId === auth.sub ||
            store.getOffersForRider(auth.sub, true).some((off) => off.orderId === order.id)));

      if (!allowed) {
        throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to view this order.');
      }

      res.json(store.serializeOrder(order));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/orders/:id/status', requireAuth, (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const statusRaw = typeof body.status === 'string' ? body.status.trim().toUpperCase() : '';
      if (!Object.values(OrderStatus).includes(statusRaw as OrderStatus)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `Invalid order status. Allowed values: ${Object.values(OrderStatus).join(', ')}.`
        );
      }

      const { order, idempotent } = store.transitionOrderStatus({
        orderId: req.params.id,
        to: statusRaw as OrderStatus,
        actorId: req.auth!.sub,
        actorRole: req.auth!.role,
        reason: typeof body.reason === 'string' ? body.reason.slice(0, 300) : undefined,
      });

      res.status(200).json({
        ...store.serializeOrder(order),
        idempotent,
      });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // M5: Live Tracking SSE Stream
  // ==========================================
  app.get('/api/orders/:id/track', requireAuth, (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found.`);
      }

      const auth = req.auth!;
      const allowed =
        auth.role === Role.ADMIN ||
        (auth.role === Role.CUSTOMER && order.customerId === auth.sub) ||
        (auth.role === Role.RESTAURANT && order.restaurantId === auth.sub) ||
        (auth.role === Role.RIDER && order.assignedRiderId === auth.sub);

      if (!allowed) {
        throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to track this order.');
      }

      const serialized = store.serializeOrder(order);
      realtime.subscribeOrder(order.id, res, {
        order_id: order.id,
        status: serialized.status,
        dispatch_status: serialized.dispatch_status,
        payment_status: serialized.payment_status,
        rider_id: serialized.rider_id,
        rider_location: serialized.rider_location,
        eta_seconds: serialized.eta_seconds,
        distance_remaining_meters: serialized.distance_remaining_meters,
        delay_reason: serialized.delay_reason,
        order: serialized,
      });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // M3 & M4: Riders, Locations, Spatial Index & Offers
  // ==========================================
  app.get('/api/riders/nearby', requireAuth, (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const radiusMeters = Math.max(100, Math.min(50_000, Number(req.query.radius_meters ?? 5_000) || 5_000));
      if (!isValidCoordinates(lat, lng)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Query parameters lat and lng must be valid coordinates.');
      }
      store.sweepOfflineRiders();
      const hits = store.spatialIndex.queryRadius({ lat, lng }, radiusMeters);
      const riders = hits
        .map((h) => {
          const r = store.riders.get(h.riderId);
          if (!r || !r.online) return null;
          return { ...store.serializeRider(r), distance_meters: Math.round(h.distanceMeters) };
        })
        .filter(Boolean);
      res.json({ riders, radius_meters: radiusMeters });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/riders', requireAuth, requireRole(Role.ADMIN), (_req: AuthedRequest, res: Response) => {
    store.sweepOfflineRiders();
    res.json({
      riders: [...store.riders.values()].map((r) => store.serializeRider(r)),
    });
  });

  app.post(
    '/api/riders/:id/location',
    requireAuth,
    requireRole(Role.RIDER, Role.ADMIN),
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const riderId = req.params.id;
        if (req.auth!.role === Role.RIDER && req.auth!.sub !== riderId) {
          throw new ApiError(403, 'FORBIDDEN', 'Riders may only update their own location.');
        }

        const body = (req.body ?? {}) as Record<string, unknown>;
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (!isValidCoordinates(lat, lng)) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'lat must be in [-90, 90] and lng in [-180, 180].');
        }

        const heading = typeof body.heading === 'number' ? body.heading : undefined;
        const speedMps = typeof body.speed_mps === 'number' ? body.speed_mps : undefined;

        const { rider, updatedOrders } = store.updateRiderLocation({
          riderId,
          lat,
          lng,
          heading,
          speedMps,
        });

        res.json({
          rider: store.serializeRider(rider),
          updated_orders: updatedOrders,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // Exact test hook contract: GET /api/riders/:id/offers -> { offers: [{ offer_id, order_id, ... }] }
  app.get(
    '/api/riders/:id/offers',
    requireAuth,
    requireRole(Role.RIDER, Role.ADMIN),
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const riderId = req.params.id;
        if (req.auth!.role === Role.RIDER && req.auth!.sub !== riderId) {
          throw new ApiError(403, 'FORBIDDEN', 'Riders may only view their own offers.');
        }
        const includeHistory = req.query.all === 'true';
        const offers = store.getOffersForRider(riderId, includeHistory).map((o) => store.serializeOffer(o));
        res.json({ offers });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    requireAuth,
    requireRole(Role.RIDER, Role.ADMIN),
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const riderId = req.params.id;
        const offerId = req.params.offerId;
        if (req.auth!.role === Role.RIDER && req.auth!.sub !== riderId) {
          throw new ApiError(403, 'FORBIDDEN', 'Riders may only accept their own offers.');
        }

        const result = store.acceptOfferAtomic({ riderId, offerId });
        res.status(200).json({
          accepted: true,
          idempotent: result.idempotent,
          offer: store.serializeOffer(result.offer),
          order: store.serializeOrder(result.order),
          rider: store.serializeRider(result.rider),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    requireAuth,
    requireRole(Role.RIDER, Role.ADMIN),
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const riderId = req.params.id;
        const offerId = req.params.offerId;
        if (req.auth!.role === Role.RIDER && req.auth!.sub !== riderId) {
          throw new ApiError(403, 'FORBIDDEN', 'Riders may only reject their own offers.');
        }
        const offer = store.rejectOffer({ riderId, offerId });
        res.json({ rejected: true, offer: store.serializeOffer(offer) });
      } catch (err) {
        next(err);
      }
    }
  );

  // ==========================================
  // M6: Signed Payment Webhook (HMAC-SHA256 + idempotency)
  // ==========================================
  app.post('/api/payments/webhook', (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
      const sigHeader = req.header('X-Signature') || req.header('x-signature');
      const { timestampSec } = verifyWebhookSignature(rawBody, sigHeader);

      const body = (req.body ?? {}) as Record<string, unknown>;
      const eventId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '';
      const eventType = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : '';
      const data = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null;
      const orderId = data && typeof data.order_id === 'string' ? data.order_id.trim() : '';
      const amountRaw = data ? data.amount : NaN;
      const amount =
        typeof amountRaw === 'number' && Number.isFinite(amountRaw)
          ? amountRaw
          : typeof amountRaw === 'string' && amountRaw.trim() !== '' && Number.isFinite(Number(amountRaw))
            ? Number(amountRaw)
            : NaN;

      if (!eventId || !eventType || !orderId || !Number.isFinite(amount)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          'Webhook payload requires id, type, data.order_id, and numeric data.amount.'
        );
      }

      const result = store.processPaymentWebhook({
        eventId,
        type: eventType,
        orderId,
        amount,
        signatureTimestamp: timestampSec,
      });

      res.status(200).json({
        received: true,
        duplicate: result.duplicate,
        payment_event_id: result.event.id,
        order_id: orderId,
        order_status: result.order?.status ?? null,
        payment_status: result.order?.paymentStatus ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // M7: AI Support (Gemini tool calling) & Delay Classification
  // ==========================================
  app.post('/api/support/ask', requireAuth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      const orderId =
        typeof body.order_id === 'string' && body.order_id.trim()
          ? body.order_id.trim()
          : typeof body.orderId === 'string' && body.orderId.trim()
            ? body.orderId.trim()
            : undefined;

      if (!question) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'question is required.');
      }

      const result = await askSupportWithTools({
        question,
        orderId,
        auth: req.auth!,
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/ops/delays/classify',
    requireAuth,
    requireRole(Role.ADMIN, Role.RESTAURANT),
    async (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const orderIds = Array.isArray(body.order_ids)
          ? body.order_ids.filter((id): id is string => typeof id === 'string')
          : undefined;
        const result = await classifyOrderDelaysForOps(orderIds);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // ==========================================
  // Interactive Ops Console Endpoints (real backend state)
  // ==========================================
  app.get('/api/ops/overview', (_req, res) => {
    res.json(getOpsSnapshot());
  });

  app.get('/api/ops/stream', (_req, res) => {
    realtime.subscribeOps(res, getOpsSnapshot());
  });

  app.post('/api/ops/simulator/start', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const status = simulator.start({
      riders: typeof body.riders === 'number' ? body.riders : 28,
      orders: typeof body.orders === 'number' ? body.orders : 40,
    });
    res.json(status);
  });

  app.post('/api/ops/simulator/stop', (_req, res) => {
    res.json(simulator.stop());
  });

  app.post('/api/ops/reset', (_req, res) => {
    simulator.reset();
    simulator.seedInitialDemoScene();
    res.json(getOpsSnapshot());
  });

  app.post('/api/ops/orders/create', (_req, res) => {
    let restaurant = [...store.restaurants.values()][0];
    let customer = [...store.customers.values()][0];
    if (!restaurant || !customer) {
      simulator.seedInitialDemoScene();
      restaurant = [...store.restaurants.values()][0];
      customer = [...store.customers.values()][0];
    }
    const { order } = store.createOrder({
      idempotencyKey: `ui_${crypto.randomBytes(6).toString('hex')}`,
      actorId: customer.id,
      actorRole: Role.CUSTOMER,
      customerId: customer.id,
      restaurantId: restaurant.id,
      items: [{ name: 'Margherita Pizza', quantity: 1, unit_price: 14.5 }],
      isDemo: true,
    });
    res.status(201).json(store.serializeOrder(order));
  });

  app.post('/api/ops/orders/:id/pay', (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found.`);
      }
      const eventId = `evt_ui_${crypto.randomBytes(5).toString('hex')}`;
      const payloadStr = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload(payloadStr, ts);
      // Verify through the exact same HMAC verification path
      verifyWebhookSignature(Buffer.from(payloadStr, 'utf8'), sig);
      const result = store.processPaymentWebhook({
        eventId,
        type: 'payment.succeeded',
        orderId: order.id,
        amount: order.total,
        signatureTimestamp: ts,
      });
      res.json({
        received: true,
        signature_preview: sig.slice(0, 32) + '...',
        order: result.order ? store.serializeOrder(result.order) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ops/orders/:id/ready', (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found.`);
      }
      const { order: updated } = store.transitionOrderStatus({
        orderId: order.id,
        to: OrderStatus.READY,
        actorId: order.restaurantId,
        actorRole: Role.RESTAURANT,
      });
      res.json(store.serializeOrder(updated));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ops/support/ask', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      const orderId = typeof body.order_id === 'string' && body.order_id.trim() ? body.order_id.trim() : undefined;
      if (!question) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'question is required.');
      }
      const result = await askSupportWithTools({
        question,
        orderId,
        auth: {
          sub: 'ops_console_admin',
          role: Role.ADMIN,
          name: 'Ops Console',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ops/delays/run', async (_req, res, next) => {
    try {
      const result = await classifyOrderDelaysForOps();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Consistent JSON 404 handler for /api/*
  app.use('/api/*', (req, _res, next) => {
    next(new ApiError(404, 'NOT_FOUND', `Endpoint ${req.method} ${req.originalUrl} not found.`));
  });

  // Consistent error response format across all endpoints
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
      return;
    }

    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body contains invalid JSON.',
        },
      });
      return;
    }

    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message,
      },
    });
  });

  return app;
}
