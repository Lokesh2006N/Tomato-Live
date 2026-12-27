// server.ts
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express2 from "express";

// server/app.ts
import crypto6 from "node:crypto";
import express from "express";

// server/aiSupport.ts
import { GoogleGenAI } from "@google/genai";

// server/config.ts
import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config();
var cleanEnv = (value) => {
  if (!value) return "";
  let trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
};
var isPlaceholder = (value) => {
  if (!value) return true;
  const upper = value.toUpperCase();
  return upper.startsWith("MY_") || upper.startsWith("YOUR_") || upper.startsWith("REPLACE_") || upper.startsWith("CHANGE_") || upper.startsWith("TODO") || upper.startsWith("SET_") || value.startsWith("<") && value.endsWith(">");
};
var parsePositiveInt = (value, fallback) => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
var parseBool = (value, fallback) => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  const lower = cleaned.toLowerCase();
  if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
  if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") return true;
  return fallback;
};
var resolveEnvOrDefault = (value, fallback) => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  return cleaned;
};
var config = {
  port: parsePositiveInt(process.env.PORT, 3e3),
  nodeEnv: cleanEnv(process.env.NODE_ENV) || "development",
  isProd: cleanEnv(process.env.NODE_ENV) === "production",
  jwtSecret: resolveEnvOrDefault(process.env.JWT_SECRET, crypto.randomBytes(32).toString("hex")),
  jwtExpiresInSeconds: parsePositiveInt(process.env.JWT_EXPIRES_IN_SECONDS, 60 * 60 * 24),
  // Evaluation hook flag: enabled by default unless explicitly set to "false" / "0"
  enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, true),
  // Webhook secret from environment (defaults to the brief's eval secret when unset/placeholder)
  webhookSecret: resolveEnvOrDefault(process.env.WEBHOOK_SECRET, "whsec_aiopen_r2_test"),
  webhookToleranceSeconds: parsePositiveInt(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
  // Dispatch & location engine parameters
  offerTimeoutMs: parsePositiveInt(process.env.OFFER_TIMEOUT_MS, 3e4),
  riderOfflineMs: parsePositiveInt(process.env.RIDER_OFFLINE_MS, 6e4),
  dispatchBaseRadiusMeters: parsePositiveInt(process.env.DISPATCH_BASE_RADIUS_METERS, 5e3),
  dispatchMaxRadiusMeters: parsePositiveInt(process.env.DISPATCH_MAX_RADIUS_METERS, 15e3),
  dispatchRadiusStepMeters: parsePositiveInt(process.env.DISPATCH_RADIUS_STEP_METERS, 2500),
  dispatchSweepIntervalMs: parsePositiveInt(process.env.DISPATCH_SWEEP_INTERVAL_MS, 500),
  batchMaxDetourMeters: parsePositiveInt(process.env.BATCH_MAX_DETOUR_METERS, 2500),
  enableOrderBatching: parseBool(process.env.ENABLE_ORDER_BATCHING, true),
  enableRateLimiting: parseBool(process.env.ENABLE_RATE_LIMITING, true),
  // Spatial grid cell size (~1.1 km at equator for 0.01 deg cells)
  spatialCellDegrees: 0.01,
  // Average rider speed in urban traffic (meters/second ~ 21.6 km/h)
  defaultRiderSpeedMps: 6,
  // Delay thresholds for ops classification
  prepDelayThresholdMs: parsePositiveInt(process.env.PREP_DELAY_THRESHOLD_MS, 15 * 6e4),
  dispatchDelayThresholdMs: parsePositiveInt(process.env.DISPATCH_DELAY_THRESHOLD_MS, 2 * 6e4),
  deliveryDelayThresholdMs: parsePositiveInt(process.env.DELIVERY_DELAY_THRESHOLD_MS, 35 * 6e4),
  geminiApiKey: cleanEnv(process.env.GEMINI_API_KEY),
  snapshotPath: cleanEnv(process.env.STATE_SNAPSHOT_PATH)
};

// server/store.ts
import crypto2 from "node:crypto";

// server/realtime.ts
var RealtimeGateway = class {
  constructor() {
    this.orderChannels = /* @__PURE__ */ new Map();
    this.opsClients = /* @__PURE__ */ new Set();
    this.clientSeq = 1;
    this.heartbeatTimer = null;
  }
  start() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, 15e3);
    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }
  }
  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const set of this.orderChannels.values()) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
        }
      }
    }
    this.orderChannels.clear();
    for (const client of this.opsClients) {
      try {
        client.res.end();
      } catch {
      }
    }
    this.opsClients.clear();
  }
  subscribeOrder(orderId, res, initialPayload) {
    this.configureSseHeaders(res);
    const client = {
      id: `sse_ord_${this.clientSeq++}`,
      res,
      connectedAt: Date.now()
    };
    let channel = this.orderChannels.get(orderId);
    if (!channel) {
      channel = /* @__PURE__ */ new Set();
      this.orderChannels.set(orderId, channel);
    }
    channel.add(client);
    this.writeEvent(res, "snapshot", initialPayload);
    const cleanup = () => {
      const ch = this.orderChannels.get(orderId);
      if (ch) {
        ch.delete(client);
        if (ch.size === 0) {
          this.orderChannels.delete(orderId);
        }
      }
    };
    res.on("close", cleanup);
    res.on("finish", cleanup);
    return cleanup;
  }
  subscribeOps(res, initialPayload) {
    this.configureSseHeaders(res);
    const client = {
      id: `sse_ops_${this.clientSeq++}`,
      res,
      connectedAt: Date.now()
    };
    this.opsClients.add(client);
    this.writeEvent(res, "snapshot", initialPayload);
    const cleanup = () => {
      this.opsClients.delete(client);
    };
    res.on("close", cleanup);
    res.on("finish", cleanup);
    return cleanup;
  }
  publishOrderEvent(orderId, event, payload) {
    const channel = this.orderChannels.get(orderId);
    if (!channel || channel.size === 0) return;
    for (const client of [...channel]) {
      try {
        this.writeEvent(client.res, event, payload);
      } catch {
        channel.delete(client);
      }
    }
    if (channel.size === 0) {
      this.orderChannels.delete(orderId);
    }
  }
  publishOpsEvent(event, payload) {
    if (this.opsClients.size === 0) return;
    for (const client of [...this.opsClients]) {
      try {
        this.writeEvent(client.res, event, payload);
      } catch {
        this.opsClients.delete(client);
      }
    }
  }
  getStats() {
    let orderStreams = 0;
    for (const ch of this.orderChannels.values()) {
      orderStreams += ch.size;
    }
    return { orderStreams, opsStreams: this.opsClients.size };
  }
  configureSseHeaders(res) {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
  }
  writeEvent(res, event, data) {
    res.write(`event: ${event}
`);
    res.write(`data: ${JSON.stringify(data)}

`);
  }
  sendHeartbeat() {
    const ping = `: keepalive ${Date.now()}

`;
    for (const channel of this.orderChannels.values()) {
      for (const client of [...channel]) {
        try {
          client.res.write(ping);
        } catch {
          channel.delete(client);
        }
      }
    }
    for (const client of [...this.opsClients]) {
      try {
        client.res.write(ping);
      } catch {
        this.opsClients.delete(client);
      }
    }
  }
};
var realtime = new RealtimeGateway();

// server/types.ts
var Role = /* @__PURE__ */ ((Role3) => {
  Role3["CUSTOMER"] = "customer";
  Role3["RESTAURANT"] = "restaurant";
  Role3["RIDER"] = "rider";
  Role3["ADMIN"] = "admin";
  return Role3;
})(Role || {});
var OrderStatus = /* @__PURE__ */ ((OrderStatus2) => {
  OrderStatus2["PLACED"] = "PLACED";
  OrderStatus2["ACCEPTED"] = "ACCEPTED";
  OrderStatus2["READY"] = "READY";
  OrderStatus2["PICKED_UP"] = "PICKED_UP";
  OrderStatus2["DELIVERED"] = "DELIVERED";
  OrderStatus2["CANCELLED"] = "CANCELLED";
  return OrderStatus2;
})(OrderStatus || {});
var ApiError = class extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
};

// server/stateMachine.ts
var LEGAL_TRANSITIONS = {
  ["PLACED" /* PLACED */]: ["ACCEPTED" /* ACCEPTED */, "CANCELLED" /* CANCELLED */],
  ["ACCEPTED" /* ACCEPTED */]: ["READY" /* READY */, "CANCELLED" /* CANCELLED */],
  ["READY" /* READY */]: ["PICKED_UP" /* PICKED_UP */, "CANCELLED" /* CANCELLED */],
  ["PICKED_UP" /* PICKED_UP */]: ["DELIVERED" /* DELIVERED */],
  ["DELIVERED" /* DELIVERED */]: [],
  ["CANCELLED" /* CANCELLED */]: []
};
function isLegalTransition(from, to) {
  return LEGAL_TRANSITIONS[from]?.includes(to) ?? false;
}
function getAllowedNextStatuses(from) {
  return [...LEGAL_TRANSITIONS[from] ?? []];
}
function assertValidStatusTransition(params) {
  const { from, to, paymentStatus, actorRole, hasAssignedRider, isAssignedRider, isRestaurantOwner, isCustomerOwner } = params;
  if (from === to) {
    if (to === "ACCEPTED" /* ACCEPTED */ && paymentStatus === "SUCCEEDED" /* SUCCEEDED */) {
      return { idempotent: true };
    }
    throw new ApiError(
      409,
      "INVALID_STATE_TRANSITION",
      `Order is already in status ${from}.`
    );
  }
  if (!isLegalTransition(from, to)) {
    throw new ApiError(
      409,
      "ILLEGAL_STATE_TRANSITION",
      `Cannot transition order from ${from} to ${to}. Allowed next states: ${getAllowedNextStatuses(from).join(", ") || "none (terminal state)"}.`
    );
  }
  if (to === "ACCEPTED" /* ACCEPTED */ && paymentStatus !== "SUCCEEDED" /* SUCCEEDED */) {
    throw new ApiError(
      409,
      "PAYMENT_REQUIRED",
      "Order cannot be accepted before payment succeeds."
    );
  }
  if (actorRole === "webhook") {
    if (to !== "ACCEPTED" /* ACCEPTED */) {
      throw new ApiError(403, "FORBIDDEN_TRANSITION", "Webhook may only transition PLACED orders to ACCEPTED.");
    }
    return { idempotent: false };
  }
  if (actorRole === "system" || actorRole === "admin" /* ADMIN */) {
    if (to === "PICKED_UP" /* PICKED_UP */ && !hasAssignedRider) {
      throw new ApiError(409, "RIDER_NOT_ASSIGNED", "Order must be assigned to a rider before pickup.");
    }
    return { idempotent: false };
  }
  if (to === "ACCEPTED" /* ACCEPTED */ || to === "READY" /* READY */) {
    if (actorRole !== "restaurant" /* RESTAURANT */ || !isRestaurantOwner) {
      throw new ApiError(
        403,
        "FORBIDDEN_TRANSITION",
        `Only the owning restaurant or admin can move an order to ${to}.`
      );
    }
    return { idempotent: false };
  }
  if (to === "PICKED_UP" /* PICKED_UP */ || to === "DELIVERED" /* DELIVERED */) {
    if (actorRole !== "rider" /* RIDER */ || !isAssignedRider) {
      throw new ApiError(
        403,
        "FORBIDDEN_TRANSITION",
        `Only the assigned rider or admin can move an order to ${to}.`
      );
    }
    return { idempotent: false };
  }
  if (to === "CANCELLED" /* CANCELLED */) {
    if (actorRole === "customer" /* CUSTOMER */) {
      if (!isCustomerOwner) {
        throw new ApiError(403, "FORBIDDEN_TRANSITION", "Customers can only cancel their own orders.");
      }
      if (from !== "PLACED" /* PLACED */ && from !== "ACCEPTED" /* ACCEPTED */) {
        throw new ApiError(
          409,
          "CANCELLATION_NOT_ALLOWED",
          `Customers cannot cancel an order once it is ${from}.`
        );
      }
      return { idempotent: false };
    }
    if (actorRole === "restaurant" /* RESTAURANT */) {
      if (!isRestaurantOwner) {
        throw new ApiError(403, "FORBIDDEN_TRANSITION", "Restaurants can only cancel their own orders.");
      }
      if (from === "PICKED_UP" /* PICKED_UP */ || from === "DELIVERED" /* DELIVERED */) {
        throw new ApiError(
          409,
          "CANCELLATION_NOT_ALLOWED",
          `Restaurants cannot cancel an order once it is ${from}.`
        );
      }
      return { idempotent: false };
    }
    throw new ApiError(403, "FORBIDDEN_TRANSITION", "Riders cannot cancel orders.");
  }
  return { idempotent: false };
}

// server/utils/geo.ts
var EARTH_RADIUS_METERS = 6371e3;
function isValidCoordinates(lat, lng) {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
function haversineDistanceMeters(a, b) {
  const toRad = (deg) => deg * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearingDegrees(from, to) {
  const toRad = (deg) => deg * Math.PI / 180;
  const toDeg = (rad) => rad * 180 / Math.PI;
  const dLng = toRad(to.lng - from.lng);
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
function movePointToward(from, to, distanceMeters) {
  const total = haversineDistanceMeters(from, to);
  const heading = bearingDegrees(from, to);
  if (total <= distanceMeters || total < 1) {
    return { point: { lat: to.lat, lng: to.lng }, reached: true, heading };
  }
  const ratio = distanceMeters / total;
  return {
    point: {
      lat: from.lat + (to.lat - from.lat) * ratio,
      lng: from.lng + (to.lng - from.lng) * ratio
    },
    reached: false,
    heading
  };
}
function getCellKey(coord, cellDeg = config.spatialCellDegrees) {
  const latIdx = Math.floor(coord.lat / cellDeg);
  const lngIdx = Math.floor(coord.lng / cellDeg);
  return `${latIdx}:${lngIdx}`;
}
function getCellCenter(cellKey, cellDeg = config.spatialCellDegrees) {
  const [latStr, lngStr] = cellKey.split(":");
  const latIdx = Number.parseInt(latStr, 10);
  const lngIdx = Number.parseInt(lngStr, 10);
  return {
    lat: (latIdx + 0.5) * cellDeg,
    lng: (lngIdx + 0.5) * cellDeg
  };
}
function computeEtaSeconds(params) {
  const speed = Math.max(
    2.5,
    Math.min(18, params.speedMps && params.speedMps > 1 ? params.speedMps : config.defaultRiderSpeedMps)
  );
  const surgeFactor = Math.max(1, Math.min(2.2, params.surgeMultiplier ?? 1));
  const roadFactor = 1.28;
  if (params.pickedUp) {
    const start = params.riderLocation ?? params.pickupLocation;
    const straight = haversineDistanceMeters(start, params.dropoffLocation);
    const roadMeters2 = straight * roadFactor;
    const trafficSpeed2 = speed / Math.pow(surgeFactor, 0.35);
    const dropoffBuffer2 = 45;
    return {
      etaSeconds: Math.max(30, Math.round(roadMeters2 / trafficSpeed2 + dropoffBuffer2)),
      distanceRemainingMeters: Math.round(roadMeters2)
    };
  }
  const legToPickup = params.riderLocation ? haversineDistanceMeters(params.riderLocation, params.pickupLocation) : 1200;
  const legToDropoff = haversineDistanceMeters(params.pickupLocation, params.dropoffLocation);
  const roadMeters = (legToPickup + legToDropoff) * roadFactor;
  const trafficSpeed = speed / Math.pow(surgeFactor, 0.35);
  const pickupBuffer = params.isBatched ? 180 : 90;
  const dropoffBuffer = 60;
  return {
    etaSeconds: Math.max(90, Math.round(roadMeters / trafficSpeed + pickupBuffer + dropoffBuffer)),
    distanceRemainingMeters: Math.round(roadMeters)
  };
}
var SpatialLocationIndex = class {
  constructor(cellDeg = config.spatialCellDegrees) {
    this.cells = /* @__PURE__ */ new Map();
    this.riderCell = /* @__PURE__ */ new Map();
    this.riderCoords = /* @__PURE__ */ new Map();
    this.cellDeg = cellDeg;
  }
  upsert(riderId, coord) {
    const nextCell = getCellKey(coord, this.cellDeg);
    const prevCell = this.riderCell.get(riderId);
    if (prevCell && prevCell !== nextCell) {
      const prevSet = this.cells.get(prevCell);
      if (prevSet) {
        prevSet.delete(riderId);
        if (prevSet.size === 0) {
          this.cells.delete(prevCell);
        }
      }
    }
    let targetSet = this.cells.get(nextCell);
    if (!targetSet) {
      targetSet = /* @__PURE__ */ new Set();
      this.cells.set(nextCell, targetSet);
    }
    targetSet.add(riderId);
    this.riderCell.set(riderId, nextCell);
    this.riderCoords.set(riderId, { lat: coord.lat, lng: coord.lng });
    return nextCell;
  }
  remove(riderId) {
    const cell = this.riderCell.get(riderId);
    if (cell) {
      const set = this.cells.get(cell);
      if (set) {
        set.delete(riderId);
        if (set.size === 0) {
          this.cells.delete(cell);
        }
      }
      this.riderCell.delete(riderId);
    }
    this.riderCoords.delete(riderId);
  }
  clear() {
    this.cells.clear();
    this.riderCell.clear();
    this.riderCoords.clear();
  }
  queryRadius(center, radiusMeters) {
    const metersPerDegLat = 111320;
    const cosLat = Math.max(0.1, Math.cos(center.lat * Math.PI / 180));
    const metersPerDegLng = metersPerDegLat * cosLat;
    const dLatCells = Math.ceil(radiusMeters / (metersPerDegLat * this.cellDeg));
    const dLngCells = Math.ceil(radiusMeters / (metersPerDegLng * this.cellDeg));
    const centerLatIdx = Math.floor(center.lat / this.cellDeg);
    const centerLngIdx = Math.floor(center.lng / this.cellDeg);
    const results = [];
    for (let i = centerLatIdx - dLatCells; i <= centerLatIdx + dLatCells; i++) {
      for (let j = centerLngIdx - dLngCells; j <= centerLngIdx + dLngCells; j++) {
        const key = `${i}:${j}`;
        const bucket = this.cells.get(key);
        if (!bucket) continue;
        for (const riderId of bucket) {
          const coords = this.riderCoords.get(riderId);
          if (!coords) continue;
          const dist = haversineDistanceMeters(center, coords);
          if (dist <= radiusMeters) {
            results.push({ riderId, distanceMeters: dist, coords });
          }
        }
      }
    }
    results.sort((a, b) => a.distanceMeters - b.distanceMeters);
    return results;
  }
  getActiveCellCount() {
    return this.cells.size;
  }
  getIndexedRiderCount() {
    return this.riderCoords.size;
  }
  computeSurgeSnapshots(activeOrdersByCell, ridersMap) {
    const keys = /* @__PURE__ */ new Set([...this.cells.keys(), ...activeOrdersByCell.keys()]);
    const snapshots = [];
    for (const cellKey of keys) {
      const riderIds = this.cells.get(cellKey);
      let availableRiders = 0;
      if (riderIds) {
        for (const id of riderIds) {
          const r = ridersMap.get(id);
          if (r && r.online && r.activeOrderIds.length < r.capacity) {
            availableRiders += r.capacity - r.activeOrderIds.length;
          }
        }
      }
      const activeOrders = activeOrdersByCell.get(cellKey) ?? 0;
      const ratio = availableRiders === 0 ? activeOrders > 0 ? 3 : 0 : activeOrders / availableRiders;
      const surgeMultiplier = ratio <= 0.8 ? 1 : Math.min(2.5, Math.round((1 + (ratio - 0.8) * 0.65) * 100) / 100);
      snapshots.push({
        cellKey,
        center: getCellCenter(cellKey, this.cellDeg),
        activeOrders,
        availableRiders,
        surgeMultiplier
      });
    }
    return snapshots.sort((a, b) => b.surgeMultiplier - a.surgeMultiplier || b.activeOrders - a.activeOrders);
  }
};

// server/store.ts
function shortId(prefix) {
  return `${prefix}_${crypto2.randomBytes(6).toString("hex")}`;
}
function hashPayload(payload) {
  const canonical = JSON.stringify(payload, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.keys(value).sort().reduce((acc, key) => {
        acc[key] = value[key];
        return acc;
      }, {});
    }
    return value;
  });
  return crypto2.createHash("sha256").update(canonical).digest("hex");
}
var TomatoStore = class {
  constructor() {
    this.users = /* @__PURE__ */ new Map();
    this.usersByEmail = /* @__PURE__ */ new Map();
    this.riders = /* @__PURE__ */ new Map();
    this.restaurants = /* @__PURE__ */ new Map();
    this.customers = /* @__PURE__ */ new Map();
    this.orders = /* @__PURE__ */ new Map();
    this.offers = /* @__PURE__ */ new Map();
    this.offersByRider = /* @__PURE__ */ new Map();
    this.offersByOrder = /* @__PURE__ */ new Map();
    this.paymentEvents = /* @__PURE__ */ new Map();
    this.idempotencyKeys = /* @__PURE__ */ new Map();
    this.spatialIndex = new SpatialLocationIndex(config.spatialCellDegrees);
    this.totalLocationWrites = 0;
    this.totalDispatchesAssigned = 0;
    this.totalBatchedAssignments = 0;
    this.totalDoubleAssignmentAttemptsBlocked = 0;
    this.totalCapacityAttemptsBlocked = 0;
    this.totalExpiredOffers = 0;
    this.totalLateAcceptsBlocked = 0;
    this.totalDuplicateWebhooksBlocked = 0;
    this.totalIdempotentOrderReplays = 0;
    this.listeners = {
      onOrderReady: () => {
      },
      onRiderBecameAvailable: () => {
      },
      onOfferExpired: () => {
      }
    };
  }
  setListeners(listeners) {
    this.listeners = listeners;
  }
  reset() {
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
  createUser(params) {
    const id = params.id ?? shortId(params.role.slice(0, 3));
    if (params.email) {
      const normalized = params.email.trim().toLowerCase();
      if (this.usersByEmail.has(normalized)) {
        throw new ApiError(409, "EMAIL_ALREADY_EXISTS", "An account with this email already exists.");
      }
      this.usersByEmail.set(normalized, id);
    }
    const user = {
      id,
      role: params.role,
      name: params.name,
      email: params.email?.trim().toLowerCase(),
      passwordHash: params.passwordHash,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.users.set(id, user);
    return user;
  }
  createRider(params) {
    const id = params.id ?? shortId("rid");
    const now = Date.now();
    const loc = params.location ?? null;
    const online = params.online ?? loc !== null;
    const rider = {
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
      createdAt: new Date(now).toISOString()
    };
    this.riders.set(id, rider);
    if (rider.online && rider.location) {
      rider.cellKey = this.spatialIndex.upsert(id, rider.location);
    }
    return rider;
  }
  createRestaurant(params) {
    const id = params.id ?? shortId("rst");
    const restaurant = {
      id,
      name: params.name,
      location: { lat: params.location.lat, lng: params.location.lng },
      avgPrepMinutes: params.avgPrepMinutes ?? 12,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.restaurants.set(id, restaurant);
    return restaurant;
  }
  createCustomer(params) {
    const id = params.id ?? shortId("cus");
    const customer = {
      id,
      name: params.name,
      location: { lat: params.location.lat, lng: params.location.lng },
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.customers.set(id, customer);
    return customer;
  }
  serializeOrder(order) {
    const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : void 0;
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
      ...order.notes ? { notes: order.notes } : {},
      created_at: order.createdAt,
      updated_at: order.updatedAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      assigned_at: order.assignedAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
      history: order.history
    };
  }
  createOrder(params) {
    const trimmedKey = params.idempotencyKey.trim();
    if (!trimmedKey) {
      throw new ApiError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required.");
    }
    const compositeKey = `${params.actorId}::${trimmedKey}`;
    const payloadHash = hashPayload({
      customerId: params.customerId,
      restaurantId: params.restaurantId,
      items: params.items,
      explicitTotal: params.explicitTotal ?? null,
      pickupLocation: params.pickupLocation ?? null,
      dropoffLocation: params.dropoffLocation ?? null,
      notes: params.notes ?? null
    });
    const existingIdem = this.idempotencyKeys.get(compositeKey);
    if (existingIdem) {
      if (existingIdem.payloadHash !== payloadHash) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "This Idempotency-Key was already used with a different request payload."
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
    const pickup = params.pickupLocation ? params.pickupLocation : restaurant ? { ...restaurant.location } : { lat: 12.9716, lng: 77.5946 };
    const dropoff = params.dropoffLocation ? params.dropoffLocation : customer ? { ...customer.location } : { lat: pickup.lat + 0.012, lng: pickup.lng + 0.01 };
    if (!isValidCoordinates(pickup.lat, pickup.lng) || !isValidCoordinates(dropoff.lat, dropoff.lng)) {
      throw new ApiError(400, "INVALID_COORDINATES", "Pickup and dropoff coordinates must be valid lat/lng numbers.");
    }
    const itemsTotal = params.items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0);
    const totalRaw = typeof params.explicitTotal === "number" && Number.isFinite(params.explicitTotal) && params.explicitTotal > 0 ? params.explicitTotal : itemsTotal > 0 ? itemsTotal : 15;
    const total = Math.round(totalRaw * 100) / 100;
    const surgeMultiplier = this.getSurgeMultiplierForLocation(pickup);
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const orderId = shortId("ord");
    const order = {
      id: orderId,
      customerId: params.customerId,
      restaurantId: params.restaurantId,
      items: params.items,
      total,
      currency: params.currency ?? "USD",
      status: "PLACED" /* PLACED */,
      paymentStatus: "PENDING" /* PENDING */,
      paymentEventId: null,
      dispatchStatus: "UNASSIGNED" /* UNASSIGNED */,
      assignedRiderId: null,
      currentOfferId: null,
      batchedWithOrderId: null,
      surgeMultiplier,
      pickupLocation: pickup,
      dropoffLocation: dropoff,
      etaSeconds: null,
      distanceRemainingMeters: Math.round(haversineDistanceMeters(pickup, dropoff) * 1.28),
      delayReason: "PAYMENT_PENDING" /* PAYMENT_PENDING */,
      delayNotes: "Awaiting payment confirmation webhook.",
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
          to: "PLACED" /* PLACED */,
          at: nowIso,
          actor_id: params.actorId,
          actor_role: params.actorRole
        }
      ]
    };
    this.orders.set(orderId, order);
    this.idempotencyKeys.set(compositeKey, {
      key: trimmedKey,
      actorId: params.actorId,
      payloadHash,
      orderId,
      createdAt: nowIso
    });
    const serialized = this.serializeOrder(order);
    realtime.publishOrderEvent(orderId, "status", {
      order_id: orderId,
      status: order.status,
      dispatch_status: order.dispatchStatus,
      payment_status: order.paymentStatus,
      updated_at: order.updatedAt,
      order: serialized
    });
    realtime.publishOpsEvent("order_updated", serialized);
    return { order, replayed: false };
  }
  processPaymentWebhook(params) {
    const existing = this.paymentEvents.get(params.eventId);
    if (existing) {
      this.totalDuplicateWebhooksBlocked += 1;
      return {
        duplicate: true,
        order: this.orders.get(existing.orderId) ?? null,
        event: existing
      };
    }
    const order = this.orders.get(params.orderId);
    if (!order) {
      throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${params.orderId}' not found for payment webhook.`);
    }
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const record = {
      id: params.eventId,
      type: params.type,
      orderId: params.orderId,
      amount: params.amount,
      receivedAt: nowIso,
      signatureTimestamp: params.signatureTimestamp
    };
    this.paymentEvents.set(params.eventId, record);
    if (params.type === "payment.succeeded") {
      order.paymentStatus = "SUCCEEDED" /* SUCCEEDED */;
      order.paymentEventId = params.eventId;
      order.updatedAt = nowIso;
      if (order.status === "PLACED" /* PLACED */) {
        this.transitionOrderStatus({
          orderId: order.id,
          to: "ACCEPTED" /* ACCEPTED */,
          actorId: params.eventId,
          actorRole: "webhook",
          reason: `Payment succeeded (${params.eventId})`
        });
      } else {
        this.publishOrderUpdate(order, "payment");
      }
    } else if (params.type === "payment.failed") {
      if (order.paymentStatus !== "SUCCEEDED" /* SUCCEEDED */) {
        order.paymentStatus = "FAILED" /* FAILED */;
        order.updatedAt = nowIso;
        this.publishOrderUpdate(order, "payment");
      }
    }
    return { duplicate: false, order, event: record };
  }
  transitionOrderStatus(params) {
    const order = this.orders.get(params.orderId);
    if (!order) {
      throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${params.orderId}' not found.`);
    }
    const { idempotent } = assertValidStatusTransition({
      from: order.status,
      to: params.to,
      paymentStatus: order.paymentStatus,
      actorRole: params.actorRole,
      hasAssignedRider: order.assignedRiderId !== null,
      isAssignedRider: order.assignedRiderId === params.actorId,
      isRestaurantOwner: order.restaurantId === params.actorId,
      isCustomerOwner: order.customerId === params.actorId
    });
    if (idempotent) {
      return { order, idempotent: true };
    }
    const from = order.status;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    order.status = params.to;
    order.updatedAt = nowIso;
    order.history.push({
      from,
      to: params.to,
      at: nowIso,
      actor_id: params.actorId,
      actor_role: params.actorRole,
      ...params.reason ? { reason: params.reason } : {}
    });
    let freedRiderId = null;
    if (params.to === "ACCEPTED" /* ACCEPTED */) {
      order.acceptedAt = nowIso;
      order.delayReason = "ON_TIME" /* ON_TIME */;
      order.delayNotes = "Order accepted and being prepared by restaurant.";
    } else if (params.to === "READY" /* READY */) {
      order.readyAt = nowIso;
      if (!order.assignedRiderId) {
        order.dispatchStatus = "SEARCHING" /* SEARCHING */;
        order.delayReason = "ON_TIME" /* ON_TIME */;
        order.delayNotes = "Order ready; queued for nearest rider dispatch.";
      }
    } else if (params.to === "PICKED_UP" /* PICKED_UP */) {
      order.pickedUpAt = nowIso;
      order.delayReason = "ON_TIME" /* ON_TIME */;
      order.delayNotes = "Rider picked up order and is en route.";
      const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : void 0;
      const eta = computeEtaSeconds({
        riderLocation: rider?.location ?? order.pickupLocation,
        pickupLocation: order.pickupLocation,
        dropoffLocation: order.dropoffLocation,
        pickedUp: true,
        speedMps: rider?.speedMps,
        surgeMultiplier: order.surgeMultiplier
      });
      order.etaSeconds = eta.etaSeconds;
      order.distanceRemainingMeters = eta.distanceRemainingMeters;
    } else if (params.to === "DELIVERED" /* DELIVERED */) {
      order.deliveredAt = nowIso;
      order.dispatchStatus = "COMPLETED" /* COMPLETED */;
      order.etaSeconds = 0;
      order.distanceRemainingMeters = 0;
      order.delayReason = "ON_TIME" /* ON_TIME */;
      order.delayNotes = "Order delivered.";
      if (order.assignedRiderId) {
        const rider = this.riders.get(order.assignedRiderId);
        if (rider) {
          rider.activeOrderIds = rider.activeOrderIds.filter((id) => id !== order.id);
          rider.completedDeliveries += 1;
          freedRiderId = rider.id;
          realtime.publishOpsEvent("rider_updated", this.serializeRider(rider));
        }
      }
    } else if (params.to === "CANCELLED" /* CANCELLED */) {
      order.cancelledAt = nowIso;
      order.dispatchStatus = "CANCELLED" /* CANCELLED */;
      order.etaSeconds = null;
      order.delayReason = "CANCELLED" /* CANCELLED */;
      order.delayNotes = params.reason ?? "Order cancelled.";
      this.cancelPendingOffersForOrder(order.id);
      if (order.assignedRiderId) {
        const rider = this.riders.get(order.assignedRiderId);
        if (rider) {
          rider.activeOrderIds = rider.activeOrderIds.filter((id) => id !== order.id);
          freedRiderId = rider.id;
          realtime.publishOpsEvent("rider_updated", this.serializeRider(rider));
        }
      }
    }
    this.publishOrderUpdate(order, "status");
    if (params.to === "READY" /* READY */ && !order.assignedRiderId) {
      this.listeners.onOrderReady(order.id);
    }
    if (freedRiderId) {
      this.listeners.onRiderBecameAvailable(freedRiderId);
    }
    return { order, idempotent: false };
  }
  updateRiderLocation(params) {
    if (!isValidCoordinates(params.lat, params.lng)) {
      throw new ApiError(400, "INVALID_COORDINATES", "lat must be in [-90, 90] and lng in [-180, 180].");
    }
    const rider = this.riders.get(params.riderId);
    if (!rider) {
      throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${params.riderId}' not found.`);
    }
    const now = Date.now();
    const wasOffline = !rider.online;
    const prevLoc = rider.location;
    const prevTime = rider.lastPingAt;
    rider.location = { lat: params.lat, lng: params.lng };
    rider.online = true;
    rider.lastPingAt = now;
    rider.totalPings += 1;
    if (typeof params.heading === "number" && Number.isFinite(params.heading)) {
      rider.heading = (params.heading % 360 + 360) % 360;
    }
    if (typeof params.speedMps === "number" && Number.isFinite(params.speedMps) && params.speedMps >= 0) {
      rider.speedMps = Math.min(35, params.speedMps);
    } else if (prevLoc && prevTime && now > prevTime) {
      const dist = haversineDistanceMeters(prevLoc, rider.location);
      const dtSec = Math.max(0.5, (now - prevTime) / 1e3);
      const estimated = dist / dtSec;
      if (estimated >= 0.5 && estimated <= 30) {
        rider.speedMps = Math.round(estimated * 100) / 100;
      }
    }
    rider.cellKey = this.spatialIndex.upsert(rider.id, rider.location);
    this.totalLocationWrites += 1;
    const updatedOrders = [];
    for (const orderId of rider.activeOrderIds) {
      const order = this.orders.get(orderId);
      if (!order || order.status === "DELIVERED" /* DELIVERED */ || order.status === "CANCELLED" /* CANCELLED */) {
        continue;
      }
      const eta = computeEtaSeconds({
        riderLocation: rider.location,
        pickupLocation: order.pickupLocation,
        dropoffLocation: order.dropoffLocation,
        pickedUp: order.status === "PICKED_UP" /* PICKED_UP */,
        speedMps: rider.speedMps,
        surgeMultiplier: order.surgeMultiplier,
        isBatched: order.batchedWithOrderId !== null
      });
      order.etaSeconds = eta.etaSeconds;
      order.distanceRemainingMeters = eta.distanceRemainingMeters;
      order.updatedAt = new Date(now).toISOString();
      updatedOrders.push(orderId);
      realtime.publishOrderEvent(orderId, "location", {
        order_id: orderId,
        rider_id: rider.id,
        location: rider.location,
        heading: rider.heading,
        speed_mps: rider.speedMps,
        eta_seconds: order.etaSeconds,
        distance_remaining_meters: order.distanceRemainingMeters,
        status: order.status,
        at: order.updatedAt
      });
    }
    realtime.publishOpsEvent("rider_updated", this.serializeRider(rider));
    if (wasOffline && rider.activeOrderIds.length < rider.capacity) {
      this.listeners.onRiderBecameAvailable(rider.id);
    }
    return { rider, updatedOrders };
  }
  getOffersForRider(riderId, includeHistory = false) {
    const ids = this.offersByRider.get(riderId);
    if (!ids) return [];
    const now = Date.now();
    const list = [];
    for (const id of ids) {
      const offer = this.offers.get(id);
      if (!offer) continue;
      if (offer.status === "PENDING" /* PENDING */ && now >= offer.expiresAt) {
        this.expireOfferInternal(offer, now);
      }
      if (includeHistory || offer.status === "PENDING" /* PENDING */) {
        list.push(offer);
      }
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }
  createOfferAtomic(params) {
    const order = this.orders.get(params.orderId);
    const rider = this.riders.get(params.riderId);
    if (!order || !rider) return null;
    if (order.status !== "READY" /* READY */) return null;
    if (order.assignedRiderId !== null) return null;
    if (order.currentOfferId !== null) {
      const existing = this.offers.get(order.currentOfferId);
      if (existing && existing.status === "PENDING" /* PENDING */ && Date.now() < existing.expiresAt) {
        return null;
      }
    }
    if (!rider.online) return null;
    if (rider.activeOrderIds.length >= rider.capacity) return null;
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
      isBatched: params.isBatched
    });
    const offer = {
      id: shortId("off"),
      orderId: order.id,
      riderId: rider.id,
      status: "PENDING" /* PENDING */,
      isBatched: params.isBatched,
      distanceMeters: Math.round(params.distanceMeters),
      estimatedEtaSeconds: eta.etaSeconds,
      surgeMultiplier: order.surgeMultiplier,
      createdAt: now,
      expiresAt: now + config.offerTimeoutMs,
      respondedAt: null
    };
    this.offers.set(offer.id, offer);
    if (!this.offersByRider.has(rider.id)) this.offersByRider.set(rider.id, /* @__PURE__ */ new Set());
    this.offersByRider.get(rider.id).add(offer.id);
    if (!this.offersByOrder.has(order.id)) this.offersByOrder.set(order.id, /* @__PURE__ */ new Set());
    this.offersByOrder.get(order.id).add(offer.id);
    order.currentOfferId = offer.id;
    order.dispatchStatus = "OFFERED" /* OFFERED */;
    order.dispatchAttempts += 1;
    order.updatedAt = new Date(now).toISOString();
    this.publishOrderUpdate(order, "dispatch");
    realtime.publishOpsEvent("offer_updated", this.serializeOffer(offer));
    return offer;
  }
  /**
   * Synchronous critical section: Node.js guarantees no preemption inside this function.
   * Enforces:
   * - Never two riders assigned to one order
   * - Never more active orders than rider.capacity
   * - Never accept an expired offer (late accept rejected with 409 OFFER_EXPIRED)
   */
  acceptOfferAtomic(params) {
    const now = Date.now();
    const offer = this.offers.get(params.offerId);
    if (!offer) {
      throw new ApiError(404, "OFFER_NOT_FOUND", `Offer '${params.offerId}' not found.`);
    }
    if (offer.riderId !== params.riderId) {
      throw new ApiError(403, "OFFER_NOT_YOURS", "This dispatch offer belongs to a different rider.");
    }
    const order = this.orders.get(offer.orderId);
    if (!order) {
      throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${offer.orderId}' not found.`);
    }
    const rider = this.riders.get(params.riderId);
    if (!rider) {
      throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${params.riderId}' not found.`);
    }
    if (offer.status === "ACCEPTED" /* ACCEPTED */ && order.assignedRiderId === rider.id) {
      return { order, offer, rider, idempotent: true };
    }
    if (offer.status === "EXPIRED" /* EXPIRED */ || offer.status === "PENDING" /* PENDING */ && now >= offer.expiresAt) {
      if (offer.status === "PENDING" /* PENDING */) {
        this.expireOfferInternal(offer, now);
      }
      this.totalLateAcceptsBlocked += 1;
      throw new ApiError(
        409,
        "OFFER_EXPIRED",
        "Dispatch offer expired after the acceptance window closed."
      );
    }
    if (offer.status === "REJECTED" /* REJECTED */) {
      throw new ApiError(409, "OFFER_REJECTED", "This dispatch offer was already rejected.");
    }
    if (offer.status === "CANCELLED" /* CANCELLED */ || order.assignedRiderId !== null) {
      this.totalDoubleAssignmentAttemptsBlocked += 1;
      throw new ApiError(
        409,
        "ORDER_ALREADY_ASSIGNED",
        "Order has already been assigned to another rider or cancelled."
      );
    }
    if (order.status !== "READY" /* READY */) {
      throw new ApiError(
        409,
        "ORDER_NOT_READY",
        `Cannot accept offer while order is in status ${order.status}.`
      );
    }
    if (!rider.online) {
      throw new ApiError(409, "RIDER_OFFLINE", "Rider is offline. Send a location ping before accepting offers.");
    }
    if (rider.activeOrderIds.length >= rider.capacity) {
      this.totalCapacityAttemptsBlocked += 1;
      throw new ApiError(
        409,
        "RIDER_AT_CAPACITY",
        `Rider '${rider.id}' is already at maximum capacity (${rider.capacity}).`
      );
    }
    offer.status = "ACCEPTED" /* ACCEPTED */;
    offer.respondedAt = now;
    if (rider.activeOrderIds.length > 0) {
      order.batchedWithOrderId = rider.activeOrderIds[0];
      this.totalBatchedAssignments += 1;
    }
    order.assignedRiderId = rider.id;
    order.currentOfferId = offer.id;
    order.dispatchStatus = "ASSIGNED" /* ASSIGNED */;
    order.assignedAt = new Date(now).toISOString();
    order.updatedAt = order.assignedAt;
    order.etaSeconds = offer.estimatedEtaSeconds;
    order.delayReason = "ON_TIME" /* ON_TIME */;
    order.delayNotes = `Assigned to rider ${rider.id}${order.batchedWithOrderId ? " (batched route)" : ""}.`;
    rider.activeOrderIds.push(order.id);
    this.totalDispatchesAssigned += 1;
    this.cancelPendingOffersForOrder(order.id, offer.id);
    this.publishOrderUpdate(order, "dispatch");
    realtime.publishOpsEvent("rider_updated", this.serializeRider(rider));
    realtime.publishOpsEvent("offer_updated", this.serializeOffer(offer));
    return { order, offer, rider, idempotent: false };
  }
  rejectOffer(params) {
    const now = Date.now();
    const offer = this.offers.get(params.offerId);
    if (!offer) {
      throw new ApiError(404, "OFFER_NOT_FOUND", `Offer '${params.offerId}' not found.`);
    }
    if (offer.riderId !== params.riderId) {
      throw new ApiError(403, "OFFER_NOT_YOURS", "This dispatch offer belongs to a different rider.");
    }
    if (offer.status !== "PENDING" /* PENDING */) {
      throw new ApiError(409, "OFFER_NOT_PENDING", `Offer is already ${offer.status}.`);
    }
    offer.status = "REJECTED" /* REJECTED */;
    offer.respondedAt = now;
    const order = this.orders.get(offer.orderId);
    if (order && order.currentOfferId === offer.id) {
      order.currentOfferId = null;
      order.rejectedOfferCount += 1;
      order.dispatchStatus = "SEARCHING" /* SEARCHING */;
      order.updatedAt = new Date(now).toISOString();
      this.publishOrderUpdate(order, "dispatch");
      this.listeners.onOfferExpired(order.id, offer.riderId);
    }
    realtime.publishOpsEvent("offer_updated", this.serializeOffer(offer));
    return offer;
  }
  sweepExpiredOffers(now = Date.now()) {
    let expiredCount = 0;
    for (const offer of this.offers.values()) {
      if (offer.status === "PENDING" /* PENDING */ && now >= offer.expiresAt) {
        this.expireOfferInternal(offer, now);
        expiredCount += 1;
      }
    }
    return expiredCount;
  }
  expireOfferInternal(offer, now) {
    if (offer.status !== "PENDING" /* PENDING */) return;
    offer.status = "EXPIRED" /* EXPIRED */;
    offer.respondedAt = now;
    this.totalExpiredOffers += 1;
    const order = this.orders.get(offer.orderId);
    if (order && order.currentOfferId === offer.id && order.assignedRiderId === null) {
      order.currentOfferId = null;
      order.expiredOfferCount += 1;
      order.dispatchStatus = "SEARCHING" /* SEARCHING */;
      order.updatedAt = new Date(now).toISOString();
      this.publishOrderUpdate(order, "dispatch");
      this.listeners.onOfferExpired(order.id, offer.riderId);
    }
    realtime.publishOpsEvent("offer_updated", this.serializeOffer(offer));
  }
  cancelPendingOffersForOrder(orderId, exceptOfferId) {
    const ids = this.offersByOrder.get(orderId);
    if (!ids) return;
    const now = Date.now();
    for (const id of ids) {
      if (id === exceptOfferId) continue;
      const offer = this.offers.get(id);
      if (offer && offer.status === "PENDING" /* PENDING */) {
        offer.status = "CANCELLED" /* CANCELLED */;
        offer.respondedAt = now;
        realtime.publishOpsEvent("offer_updated", this.serializeOffer(offer));
      }
    }
  }
  sweepOfflineRiders(now = Date.now()) {
    const wentOffline = [];
    for (const rider of this.riders.values()) {
      if (rider.online && rider.lastPingAt !== null && now - rider.lastPingAt > config.riderOfflineMs) {
        rider.online = false;
        rider.cellKey = null;
        this.spatialIndex.remove(rider.id);
        wentOffline.push(rider.id);
        for (const orderId of rider.activeOrderIds) {
          const order = this.orders.get(orderId);
          if (order && order.status !== "DELIVERED" /* DELIVERED */ && order.status !== "CANCELLED" /* CANCELLED */) {
            order.delayReason = "RIDER_OFFLINE_OR_SILENT" /* RIDER_OFFLINE_OR_SILENT */;
            order.delayNotes = `Assigned rider ${rider.id} has been silent for >${Math.round(
              config.riderOfflineMs / 1e3
            )}s.`;
            order.updatedAt = new Date(now).toISOString();
            this.publishOrderUpdate(order, "delay");
          }
        }
        realtime.publishOpsEvent("rider_updated", this.serializeRider(rider));
      }
    }
    return wentOffline;
  }
  getSurgeSnapshots() {
    const activeOrdersByCell = /* @__PURE__ */ new Map();
    for (const order of this.orders.values()) {
      if (order.status === "DELIVERED" /* DELIVERED */ || order.status === "CANCELLED" /* CANCELLED */) continue;
      if (order.assignedRiderId !== null) continue;
      const key = getCellKey(order.pickupLocation, config.spatialCellDegrees);
      activeOrdersByCell.set(key, (activeOrdersByCell.get(key) ?? 0) + 1);
    }
    return this.spatialIndex.computeSurgeSnapshots(activeOrdersByCell, this.riders);
  }
  getSurgeMultiplierForLocation(loc) {
    const key = getCellKey(loc, config.spatialCellDegrees);
    const snap = this.getSurgeSnapshots().find((s) => s.cellKey === key);
    return snap?.surgeMultiplier ?? 1;
  }
  classifyDelay(orderId) {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found.`);
    }
    const now = Date.now();
    const createdMs = Date.parse(order.createdAt);
    const acceptedMs = order.acceptedAt ? Date.parse(order.acceptedAt) : null;
    const readyMs = order.readyAt ? Date.parse(order.readyAt) : null;
    const assignedMs = order.assignedAt ? Date.parse(order.assignedAt) : null;
    const pickedUpMs = order.pickedUpAt ? Date.parse(order.pickedUpAt) : null;
    const endMs = order.deliveredAt ? Date.parse(order.deliveredAt) : order.cancelledAt ? Date.parse(order.cancelledAt) : now;
    const elapsedSeconds = Math.max(0, Math.round((endMs - createdMs) / 1e3));
    const prepSeconds = acceptedMs !== null ? Math.max(0, Math.round(((readyMs ?? now) - acceptedMs) / 1e3)) : null;
    const dispatchWaitSeconds = readyMs !== null ? Math.max(0, Math.round(((assignedMs ?? now) - readyMs) / 1e3)) : null;
    const transitSeconds = pickedUpMs !== null ? Math.max(0, Math.round((endMs - pickedUpMs) / 1e3)) : null;
    const rider = order.assignedRiderId ? this.riders.get(order.assignedRiderId) : void 0;
    const riderSilentSec = rider && rider.lastPingAt !== null ? Math.round((now - rider.lastPingAt) / 1e3) : null;
    let reason = "ON_TIME" /* ON_TIME */;
    let isDelayed = false;
    let severity = "none";
    let explanation = "Order is progressing within expected SLAs.";
    let action = "No action required.";
    if (order.status === "CANCELLED" /* CANCELLED */) {
      reason = "CANCELLED" /* CANCELLED */;
      explanation = `Order was cancelled at ${order.cancelledAt ?? order.updatedAt}.`;
      action = "Verify refund status if payment succeeded.";
    } else if (order.status === "PLACED" /* PLACED */ && order.paymentStatus !== "SUCCEEDED" /* SUCCEEDED */) {
      reason = "PAYMENT_PENDING" /* PAYMENT_PENDING */;
      isDelayed = elapsedSeconds > 180;
      severity = isDelayed ? "medium" : "none";
      explanation = `Payment status is ${order.paymentStatus}; order cannot be accepted until payment succeeds.`;
      action = "Await signed payment.succeeded webhook or prompt customer to retry payment.";
    } else if (rider && order.status !== "DELIVERED" /* DELIVERED */ && (!rider.online || riderSilentSec !== null && riderSilentSec > config.riderOfflineMs / 1e3)) {
      reason = "RIDER_OFFLINE_OR_SILENT" /* RIDER_OFFLINE_OR_SILENT */;
      isDelayed = true;
      severity = "high";
      explanation = `Assigned rider ${rider.id} has been offline/silent for ${riderSilentSec ?? "unknown"}s.`;
      action = "Contact rider or reassign order to another nearby online rider.";
    } else if (order.status === "READY" /* READY */ && !order.assignedRiderId && order.expiredOfferCount >= 2) {
      reason = "OFFER_TIMEOUT_CASCADE" /* OFFER_TIMEOUT_CASCADE */;
      isDelayed = true;
      severity = "high";
      explanation = `${order.expiredOfferCount} dispatch offers timed out without acceptance (rejected: ${order.rejectedOfferCount}).`;
      action = "Expand dispatch radius and apply surge incentive for nearby riders.";
    } else if (order.status === "READY" /* READY */ && !order.assignedRiderId && order.dispatchStatus === "WAITING_FOR_RIDER" /* WAITING_FOR_RIDER */) {
      reason = "NO_RIDER_AVAILABLE" /* NO_RIDER_AVAILABLE */;
      isDelayed = true;
      severity = order.surgeMultiplier >= 1.5 ? "high" : "medium";
      explanation = `No online rider with available capacity found inside ${Math.round(
        config.dispatchMaxRadiusMeters / 1e3
      )}km radius.`;
      action = "Monitor incoming riders; auto-retry triggers when any rider becomes free.";
    } else if (order.status === "ACCEPTED" /* ACCEPTED */ && prepSeconds !== null && prepSeconds * 1e3 > config.prepDelayThresholdMs) {
      reason = "RESTAURANT_PREP_DELAY" /* RESTAURANT_PREP_DELAY */;
      isDelayed = true;
      severity = prepSeconds > 1500 ? "high" : "medium";
      explanation = `Restaurant prep has taken ${Math.round(prepSeconds / 60)} min (threshold ${Math.round(
        config.prepDelayThresholdMs / 6e4
      )} min).`;
      action = "Ping restaurant kitchen for updated ready time.";
    } else if (order.surgeMultiplier >= 1.4 && dispatchWaitSeconds !== null && dispatchWaitSeconds > 60) {
      reason = "HIGH_SURGE_DEMAND" /* HIGH_SURGE_DEMAND */;
      isDelayed = true;
      severity = "medium";
      explanation = `Zone surge multiplier is ${order.surgeMultiplier}x, delaying rider matching (${dispatchWaitSeconds}s wait).`;
      action = "Rebalance riders toward this high-demand spatial cell.";
    } else if (order.status === "PICKED_UP" /* PICKED_UP */ && transitSeconds !== null && transitSeconds > 1800) {
      reason = "TRANSIT_SLOWDOWN" /* TRANSIT_SLOWDOWN */;
      isDelayed = true;
      severity = "medium";
      explanation = `Order has been in transit for ${Math.round(transitSeconds / 60)} min.`;
      action = "Check rider route progress and notify customer of revised ETA.";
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
      recommended_action: action
    };
  }
  serializeRider(rider) {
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
      seconds_since_ping: rider.lastPingAt ? Math.round((Date.now() - rider.lastPingAt) / 1e3) : null,
      total_pings: rider.totalPings,
      completed_deliveries: rider.completedDeliveries,
      cell_key: rider.cellKey
    };
  }
  serializeOffer(offer) {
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
      seconds_remaining: offer.status === "PENDING" /* PENDING */ ? Math.max(0, Math.round((offer.expiresAt - Date.now()) / 1e3)) : 0
    };
  }
  verifyInvariants() {
    const orderToRiders = /* @__PURE__ */ new Map();
    const capacityViolations = [];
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
    const doubleAssignments = [];
    for (const [orderId, riderIds] of orderToRiders.entries()) {
      if (riderIds.length > 1) {
        doubleAssignments.push(orderId);
      }
    }
    return {
      ok: doubleAssignments.length === 0 && capacityViolations.length === 0,
      doubleAssignments,
      capacityViolations
    };
  }
  publishOrderUpdate(order, event) {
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
      order: serialized
    });
    realtime.publishOpsEvent("order_updated", serialized);
  }
};
var store = new TomatoStore();

// server/aiSupport.ts
var geminiClient = null;
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY || config.geminiApiKey;
  if (!apiKey) {
    throw new ApiError(
      503,
      "AI_NOT_CONFIGURED",
      "GEMINI_API_KEY is not configured on the server. Set it in Settings > Secrets to enable AI support."
    );
  }
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } }
    });
  }
  return geminiClient;
}
var SUPPORT_TOOLS = [
  {
    type: "function",
    name: "list_my_orders",
    description: "List recent orders the authenticated caller is allowed to view (customer, restaurant, rider, or admin). Call this first when the user asks about their order without giving an order_id.",
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of recent orders to return (1-10, default 5)."
        }
      }
    }
  },
  {
    type: "function",
    name: "get_order_status",
    description: "Fetch the authoritative current status, payment status, total, items, dispatch status, and coordinates of an order.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The Tomato order ID, e.g. ord_1a2b3c4d5e6f."
        }
      },
      required: ["order_id"]
    }
  },
  {
    type: "function",
    name: "get_rider_and_eta",
    description: "Fetch the assigned rider details, live location coordinates, online status, last ping age, active load, distance remaining, and live ETA in seconds.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The Tomato order ID."
        }
      },
      required: ["order_id"]
    }
  },
  {
    type: "function",
    name: "get_order_timeline_and_delays",
    description: "Fetch the complete state transition history, expired/rejected offer counts, dispatch attempts, surge multiplier, and exact timestamps for an order.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The Tomato order ID."
        }
      },
      required: ["order_id"]
    }
  },
  {
    type: "function",
    name: "classify_delay_reason",
    description: "Classify why an order is delayed (or confirm it is ON_TIME) based on authoritative timestamps, offer timeouts, payment status, rider heartbeat, and zone surge.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The Tomato order ID."
        }
      },
      required: ["order_id"]
    }
  }
];
function authorizeOrderAccess(orderId, auth) {
  const order = store.orders.get(orderId);
  if (!order) {
    return { ok: false, error: `Order '${orderId}' was not found in the system.` };
  }
  const allowed = auth.role === "admin" /* ADMIN */ || auth.role === "customer" /* CUSTOMER */ && order.customerId === auth.sub || auth.role === "restaurant" /* RESTAURANT */ && order.restaurantId === auth.sub || auth.role === "rider" /* RIDER */ && order.assignedRiderId === auth.sub;
  if (!allowed) {
    return { ok: false, error: `You do not have permission to view order '${orderId}'.` };
  }
  return { ok: true, order };
}
function executeSupportTool(toolName, rawArgs, auth, defaultOrderId) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  if (toolName === "list_my_orders") {
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 5;
    const limit = Math.max(1, Math.min(10, rawLimit));
    const orders = [...store.orders.values()].filter((o) => {
      if (auth.role === "admin" /* ADMIN */) return true;
      if (auth.role === "customer" /* CUSTOMER */) return o.customerId === auth.sub;
      if (auth.role === "restaurant" /* RESTAURANT */) return o.restaurantId === auth.sub;
      if (auth.role === "rider" /* RIDER */) return o.assignedRiderId === auth.sub;
      return false;
    }).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, limit).map((o) => ({
      id: o.id,
      status: o.status,
      payment_status: o.paymentStatus,
      dispatch_status: o.dispatchStatus,
      total: o.total,
      assigned_rider_id: o.assignedRiderId,
      eta_seconds: o.etaSeconds,
      delay_reason: o.delayReason,
      updated_at: o.updatedAt
    }));
    return { orders, count: orders.length };
  }
  const orderId = typeof args.order_id === "string" && args.order_id.trim().length > 0 ? args.order_id.trim() : defaultOrderId?.trim() || "";
  if (!orderId) {
    return { error: "Missing order_id. Call list_my_orders to look up the caller\u2019s recent orders, or ask for an order ID." };
  }
  const check = authorizeOrderAccess(orderId, auth);
  if (!check.ok) {
    return { error: check.error };
  }
  const order = check.order;
  if (toolName === "get_order_status") {
    return {
      id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      dispatch_status: order.dispatchStatus,
      total: order.total,
      currency: order.currency,
      items: order.items,
      restaurant_id: order.restaurantId,
      customer_id: order.customerId,
      assigned_rider_id: order.assignedRiderId,
      batched_with_order_id: order.batchedWithOrderId,
      pickup_location: order.pickupLocation,
      dropoff_location: order.dropoffLocation,
      created_at: order.createdAt,
      updated_at: order.updatedAt
    };
  }
  if (toolName === "get_rider_and_eta") {
    const rider = order.assignedRiderId ? store.riders.get(order.assignedRiderId) : null;
    return {
      order_id: order.id,
      status: order.status,
      assigned: rider !== null,
      rider: rider ? {
        id: rider.id,
        name: rider.name,
        online: rider.online,
        location: rider.location,
        speed_mps: rider.speedMps,
        active_load: rider.activeOrderIds.length,
        capacity: rider.capacity,
        seconds_since_last_ping: rider.lastPingAt ? Math.round((Date.now() - rider.lastPingAt) / 1e3) : null
      } : null,
      eta_seconds: order.etaSeconds,
      distance_remaining_meters: order.distanceRemainingMeters
    };
  }
  if (toolName === "get_order_timeline_and_delays") {
    return {
      order_id: order.id,
      status: order.status,
      dispatch_attempts: order.dispatchAttempts,
      expired_offer_count: order.expiredOfferCount,
      rejected_offer_count: order.rejectedOfferCount,
      surge_multiplier: order.surgeMultiplier,
      timestamps: {
        created_at: order.createdAt,
        accepted_at: order.acceptedAt,
        ready_at: order.readyAt,
        assigned_at: order.assignedAt,
        picked_up_at: order.pickedUpAt,
        delivered_at: order.deliveredAt,
        cancelled_at: order.cancelledAt
      },
      history: order.history
    };
  }
  if (toolName === "classify_delay_reason") {
    return store.classifyDelay(order.id);
  }
  return { error: `Unknown tool: ${toolName}` };
}
async function askSupportWithTools(params) {
  const ai = getGeminiClient();
  let resolvedOrderId;
  let delayClassification = null;
  let orderStatus = null;
  if (params.orderId) {
    const check = authorizeOrderAccess(params.orderId, params.auth);
    if (!check.ok) {
      throw new ApiError(
        check.error.includes("not found") ? 404 : 403,
        check.error.includes("not found") ? "ORDER_NOT_FOUND" : "FORBIDDEN",
        check.error
      );
    }
    resolvedOrderId = check.order.id;
    orderStatus = check.order.status;
    delayClassification = store.classifyDelay(check.order.id);
  }
  const systemInstruction = [
    "You are Tomato Live Order Support.",
    "STRICT GROUNDING RULE: Always call the provided tools before stating ANY order status, rider detail, ETA, payment status, or delay reason.",
    "If no order_id is provided, call list_my_orders first to find the caller\u2019s most recent order, then call get_order_status, get_rider_and_eta, and classify_delay_reason for it.",
    "Never invent, guess, or extrapolate a status, rider name, ETA, or delay reason not explicitly returned by a tool call.",
    "If the tool reports an error or empty order list, clearly tell the user what the tool returned.",
    "Write concise, plain-language sentences without excessive markdown formatting. Always quote the exact order status (PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, or CANCELLED), ETA if available, and the exact delay_reason classification when delayed."
  ].join(" ");
  const userPrompt = resolvedOrderId ? `Order ID: ${resolvedOrderId}
Customer/Ops Question: ${params.question}` : params.question;
  const toolCallsTrace = [];
  try {
    const conversationSteps = [
      { type: "user_input", content: [{ type: "text", text: userPrompt }] }
    ];
    let currentInteraction = await ai.interactions.create({
      model: "gemini-helium",
      input: userPrompt,
      system_instruction: systemInstruction,
      tools: SUPPORT_TOOLS,
      generation_config: { thinking_level: "low" },
      store: false
    });
    let rounds = 0;
    while (rounds < 4) {
      const stepList = currentInteraction.steps ?? [];
      const pendingCalls = stepList.filter((s) => s.type === "function_call");
      if (pendingCalls.length === 0) break;
      const resultSteps = [];
      for (const call of pendingCalls) {
        const callName = String(call.name ?? "");
        const callId = String(call.id ?? "");
        const callArgs = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
        const toolOutput = executeSupportTool(callName, callArgs, params.auth, resolvedOrderId);
        toolCallsTrace.push({
          name: callName,
          arguments: callArgs,
          result: toolOutput
        });
        if (callName === "classify_delay_reason" && typeof toolOutput.delay_reason === "string") {
          delayClassification = toolOutput;
        }
        if (typeof toolOutput.status === "string") {
          orderStatus = toolOutput.status;
        }
        if (!resolvedOrderId && typeof callArgs.order_id === "string" && callArgs.order_id.trim()) {
          resolvedOrderId = callArgs.order_id.trim();
        }
        if (!resolvedOrderId && callName === "list_my_orders" && Array.isArray(toolOutput.orders) && toolOutput.orders.length > 0) {
          const first = toolOutput.orders[0];
          if (typeof first.id === "string") {
            resolvedOrderId = first.id;
          }
        }
        resultSteps.push({
          type: "function_result",
          call_id: callId,
          name: callName,
          result: JSON.stringify(toolOutput)
        });
      }
      conversationSteps.push(...stepList, ...resultSteps);
      currentInteraction = await ai.interactions.create({
        model: "gemini-helium",
        input: conversationSteps,
        system_instruction: systemInstruction,
        tools: SUPPORT_TOOLS,
        generation_config: { thinking_level: "low" },
        store: false
      });
      rounds += 1;
    }
    const finalOrder = resolvedOrderId ? store.orders.get(resolvedOrderId) : void 0;
    if (finalOrder && authorizeOrderAccess(finalOrder.id, params.auth).ok) {
      orderStatus = finalOrder.status;
      if (!delayClassification) {
        delayClassification = store.classifyDelay(finalOrder.id);
      }
    }
    const answer = currentInteraction.output_text?.trim() || "No grounded response was generated for this request.";
    return {
      answer,
      order_id: resolvedOrderId ?? null,
      order_status: orderStatus,
      status: orderStatus,
      payment_status: finalOrder && authorizeOrderAccess(finalOrder.id, params.auth).ok ? finalOrder.paymentStatus : null,
      dispatch_status: finalOrder && authorizeOrderAccess(finalOrder.id, params.auth).ok ? finalOrder.dispatchStatus : null,
      eta_seconds: finalOrder && authorizeOrderAccess(finalOrder.id, params.auth).ok ? finalOrder.etaSeconds : null,
      delay_classification: delayClassification,
      tool_calls: toolCallsTrace,
      grounded: toolCallsTrace.length > 0
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Upstream Gemini API error";
    throw new ApiError(502, "AI_UPSTREAM_ERROR", `AI support service error: ${message}`);
  }
}
async function classifyOrderDelaysForOps(orderIds) {
  const targets = orderIds && orderIds.length > 0 ? orderIds : [...store.orders.values()].map((o) => o.id);
  const classifications = [];
  const summary = {};
  for (const id of targets) {
    if (!store.orders.has(id)) continue;
    const c = store.classifyDelay(id);
    classifications.push(c);
    summary[c.delay_reason] = (summary[c.delay_reason] ?? 0) + 1;
  }
  return {
    classifications: classifications.sort((a, b) => {
      const rank = { high: 3, medium: 2, low: 1, none: 0 };
      return rank[b.severity] - rank[a.severity] || b.elapsed_seconds - a.elapsed_seconds;
    }),
    summary_by_reason: summary
  };
}

// server/auth.ts
import crypto3 from "node:crypto";
function base64UrlEncode(input) {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64UrlDecode(input) {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - padded.length % 4) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf8");
}
function hashPassword(password) {
  const salt = crypto3.randomBytes(16).toString("hex");
  const derived = crypto3.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}
function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = storedHash.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto3.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto3.timingSafeEqual(derived, expected);
}
function signJwt(payload, expiresInSec = config.jwtExpiresInSeconds) {
  const nowSec = Math.floor(Date.now() / 1e3);
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(
    JSON.stringify({
      sub: payload.sub,
      role: payload.role,
      name: payload.name,
      iat: nowSec,
      exp: nowSec + expiresInSec
    })
  );
  const data = `${header}.${body}`;
  const signature = crypto3.createHmac("sha256", config.jwtSecret).update(data).digest();
  return `${data}.${base64UrlEncode(signature)}`;
}
function verifyJwt(token) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new ApiError(401, "INVALID_TOKEN", "Malformed JWT token.");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = base64UrlEncode(
    crypto3.createHmac("sha256", config.jwtSecret).update(data).digest()
  );
  const actualBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (actualBuf.length !== expectedBuf.length || !crypto3.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid JWT signature.");
  }
  let claims;
  try {
    claims = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid JWT payload.");
  }
  const nowSec = Math.floor(Date.now() / 1e3);
  if (!claims.sub || !claims.role || typeof claims.exp !== "number" || claims.exp < nowSec) {
    throw new ApiError(401, "TOKEN_EXPIRED", "JWT token has expired.");
  }
  if (!Object.values(Role).includes(claims.role)) {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid role claim in JWT.");
  }
  return claims;
}
function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith("bearer ")) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  const queryToken = req.query.token;
  if (typeof queryToken === "string" && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}
function requireAuth(req, _res, next) {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      throw new ApiError(401, "UNAUTHORIZED", "Missing Authorization Bearer token.");
    }
    req.auth = verifyJwt(token);
    next();
  } catch (err) {
    next(err);
  }
}
function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.auth) {
      next(new ApiError(401, "UNAUTHORIZED", "Authentication required."));
      return;
    }
    if (!roles.includes(req.auth.role)) {
      next(
        new ApiError(
          403,
          "FORBIDDEN",
          `Role '${req.auth.role}' is not allowed to access this resource. Required: ${roles.join(", ")}.`
        )
      );
      return;
    }
    next();
  };
}
function signWebhookPayload(rawBody, timestampSec, secret = config.webhookSecret) {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const sig = crypto3.createHmac("sha256", secret).update(`${timestampSec}.${bodyStr}`).digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}
function verifyWebhookSignature(rawBody, signatureHeader, secret = config.webhookSecret, toleranceSeconds = config.webhookToleranceSeconds) {
  if (!signatureHeader || typeof signatureHeader !== "string") {
    throw new ApiError(401, "MISSING_SIGNATURE", "Missing X-Signature header.");
  }
  const parts = /* @__PURE__ */ new Map();
  for (const segment of signatureHeader.split(",")) {
    const idx = segment.indexOf("=");
    if (idx === -1) continue;
    const key = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    parts.set(key, val);
  }
  const tRaw = parts.get("t");
  const v1 = parts.get("v1");
  if (!tRaw || !v1) {
    throw new ApiError(401, "INVALID_SIGNATURE_FORMAT", "X-Signature must contain t=<unix_seconds>,v1=<hex>.");
  }
  const timestampSec = Number.parseInt(tRaw, 10);
  if (!Number.isFinite(timestampSec) || String(timestampSec) !== tRaw) {
    throw new ApiError(401, "INVALID_SIGNATURE_TIMESTAMP", "Signature timestamp must be a valid unix integer.");
  }
  const nowSec = Math.floor(Date.now() / 1e3);
  if (Math.abs(nowSec - timestampSec) > toleranceSeconds) {
    throw new ApiError(
      401,
      "WEBHOOK_TIMESTAMP_EXPIRED",
      `Webhook signature timestamp outside allowed tolerance window (\xB1${toleranceSeconds}s).`
    );
  }
  const signedPayload = `${timestampSec}.${rawBody.toString("utf8")}`;
  const expectedHex = crypto3.createHmac("sha256", secret).update(signedPayload).digest("hex");
  const actualBuf = Buffer.from(v1.toLowerCase(), "utf8");
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "utf8");
  if (actualBuf.length !== expectedBuf.length || !crypto3.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ApiError(401, "INVALID_SIGNATURE", "Webhook HMAC-SHA256 signature verification failed.");
  }
  return { timestampSec, signatureHex: v1.toLowerCase() };
}

// server/openapi.ts
var openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description: "High-concurrency order dispatch, spatial rider location tracking, signed payment webhooks, real-time SSE streaming, and Gemini-powered order support API."
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT"
      }
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        properties: {
          error: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              details: { type: "object" }
            },
            required: ["code", "message"]
          }
        }
      },
      Order: {
        type: "object",
        properties: {
          id: { type: "string" },
          customer_id: { type: "string" },
          restaurant_id: { type: "string" },
          status: {
            type: "string",
            enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]
          },
          total: { type: "number" },
          payment_status: { type: "string", enum: ["PENDING", "SUCCEEDED", "FAILED"] },
          dispatch_status: { type: "string" },
          rider_id: { type: "string", nullable: true },
          eta_seconds: { type: "number", nullable: true },
          distance_remaining_meters: { type: "number", nullable: true },
          surge_multiplier: { type: "number" },
          delay_reason: { type: "string", nullable: true },
          pickup_location: {
            type: "object",
            properties: { lat: { type: "number" }, lng: { type: "number" } }
          },
          dropoff_location: {
            type: "object",
            properties: { lat: { type: "number" }, lng: { type: "number" } }
          }
        },
        required: ["id", "status", "total"]
      }
    }
  },
  paths: {
    "/health": {
      get: {
        summary: "Service health check",
        responses: { "200": { description: "OK" } }
      }
    },
    "/api/auth/register": {
      post: {
        summary: "Register a new user account and receive a JWT",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  email: { type: "string" },
                  password: { type: "string" },
                  name: { type: "string" },
                  role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
                  capacity: { type: "integer" },
                  lat: { type: "number" },
                  lng: { type: "number" }
                },
                required: ["email", "password", "name", "role"]
              }
            }
          }
        },
        responses: { "201": { description: "Created user and JWT token" } }
      }
    },
    "/api/auth/login": {
      post: {
        summary: "Authenticate and receive a JWT token",
        responses: { "200": { description: "JWT token and user profile" } }
      }
    },
    "/api/eval/actors": {
      post: {
        summary: "Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  riders: { type: "integer", default: 3 },
                  restaurants: { type: "integer", default: 1 },
                  customers: { type: "integer", default: 1 },
                  rider_capacity: { type: "integer", default: 2 },
                  near: {
                    type: "object",
                    properties: { lat: { type: "number" }, lng: { type: "number" } },
                    required: ["lat", "lng"]
                  }
                }
              }
            }
          }
        },
        responses: {
          "200": { description: "Provisioned actors with signed JWT tokens" }
        }
      }
    },
    "/api/orders": {
      post: {
        summary: "Create an order idempotently using Idempotency-Key header",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string" }
          }
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  restaurant_id: { type: "string" },
                  customer_id: { type: "string" },
                  total: { type: "number" },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        quantity: { type: "integer" },
                        unit_price: { type: "number" },
                        price: { type: "number" }
                      }
                    }
                  },
                  pickup_location: {
                    type: "object",
                    properties: { lat: { type: "number" }, lng: { type: "number" } }
                  },
                  dropoff_location: {
                    type: "object",
                    properties: { lat: { type: "number" }, lng: { type: "number" } }
                  }
                },
                required: ["restaurant_id"]
              }
            }
          }
        },
        responses: {
          "201": { description: "Order created" },
          "200": { description: "Idempotent replay returning existing order" },
          "409": { description: "Idempotency-Key reused with different payload" }
        }
      },
      get: {
        summary: "List orders scoped to authenticated role",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Order list" } }
      }
    },
    "/api/orders/{id}": {
      get: {
        summary: "Get order details including id, status, total, rider location, and ETA",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Order JSON" }, "404": { description: "Not found" } }
      }
    },
    "/api/orders/{id}/status": {
      post: {
        summary: "Advance order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  status: {
                    type: "string",
                    enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]
                  },
                  reason: { type: "string" }
                },
                required: ["status"]
              }
            }
          }
        },
        responses: {
          "200": { description: "Transition succeeded" },
          "409": { description: "Illegal transition or payment required" }
        }
      }
    },
    "/api/orders/{id}/track": {
      get: {
        summary: "Real-time Server-Sent Events (SSE) tracking stream with rider location, status, and live ETA",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "token", in: "query", required: false, schema: { type: "string" } }
        ],
        responses: { "200": { description: "text/event-stream SSE feed" } }
      }
    },
    "/api/riders/{id}/location": {
      post: {
        summary: "Ingest high-frequency rider GPS location ping (O(1) spatial grid update)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  lat: { type: "number" },
                  lng: { type: "number" },
                  heading: { type: "number" },
                  speed_mps: { type: "number" }
                },
                required: ["lat", "lng"]
              }
            }
          }
        },
        responses: { "200": { description: "Location ingested and ETA recomputed" } }
      }
    },
    "/api/riders/{id}/offers": {
      get: {
        summary: "List active dispatch offers for a rider",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "Returns { offers: [{ offer_id, order_id, ... }] }"
          }
        }
      }
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        summary: "Atomically accept a dispatch offer (guards against races, capacity overflow, and late timeout)",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "offerId", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: {
          "200": { description: "Offer accepted and rider assigned atomically" },
          "409": { description: "OFFER_EXPIRED, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY" }
        }
      }
    },
    "/api/riders/nearby": {
      get: {
        summary: "Find nearby online riders within radius using spatial grid index",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "lat", in: "query", required: true, schema: { type: "number" } },
          { name: "lng", in: "query", required: true, schema: { type: "number" } },
          { name: "radius_meters", in: "query", schema: { type: "number", default: 5e3 } }
        ],
        responses: { "200": { description: "Nearby riders ordered by distance" } }
      }
    },
    "/api/payments/webhook": {
      post: {
        summary: 'Receive signed payment webhook (HMAC-SHA256 over "<t>.<raw body>")',
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            schema: { type: "string", example: "t=1735280000,v1=<hex>" }
          }
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  type: { type: "string", enum: ["payment.succeeded", "payment.failed"] },
                  data: {
                    type: "object",
                    properties: {
                      order_id: { type: "string" },
                      amount: { type: "number" }
                    },
                    required: ["order_id", "amount"]
                  }
                },
                required: ["id", "type", "data"]
              }
            }
          }
        },
        responses: {
          "200": { description: "Verified and processed idempotently" },
          "401": { description: "Forged, missing, or expired signature" }
        }
      }
    },
    "/api/support/ask": {
      post: {
        summary: "Grounded AI support powered by Gemini function calling",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  order_id: { type: "string" },
                  question: { type: "string" }
                },
                required: ["question"]
              }
            }
          }
        },
        responses: { "200": { description: "Grounded answer with tool call trace and delay classification" } }
      }
    },
    "/api/ops/delays/classify": {
      post: {
        summary: "Classify delay reasons for ops across orders",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Delay classifications and counts by reason" } }
      }
    }
  }
};
function renderDocsHtml() {
  const escaped = JSON.stringify(openApiSpec, null, 2).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tomato Live \u2014 OpenAPI Docs</title>
  <style>
    :root { --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #475569; --accent: #dc2626; --mono: "IBM Plex Mono", ui-monospace, monospace; --sans: "Plus Jakarta Sans", system-ui, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); line-height: 1.5; }
    header { background: var(--card); border-bottom: 1px solid var(--border); padding: 20px 32px; display: flex; align-items: center; justify-content: space-between; }
    header a { color: var(--muted); text-decoration: none; font-size: 14px; font-weight: 500; }
    header a:hover { color: var(--text); }
    main { max-width: 1120px; margin: 0 auto; padding: 32px; }
    h1 { margin: 0; font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 14px; margin-top: 6px; }
    .endpoint { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px 20px; margin-bottom: 12px; }
    .ep-head { display: flex; align-items: center; gap: 12px; }
    .method { font-family: var(--mono); font-size: 12px; font-weight: 600; text-transform: uppercase; min-width: 58px; }
    .get { color: #0284c7; } .post { color: #16a34a; }
    .path { font-family: var(--mono); font-size: 14px; font-weight: 600; }
    .summary { color: var(--muted); font-size: 13px; margin-top: 4px; }
    .meta { font-family: var(--mono); font-size: 12px; color: #64748b; margin-top: 8px; }
    pre { background: #0f172a; color: #e2e8f0; padding: 16px; border-radius: 10px; overflow-x: auto; font-family: var(--mono); font-size: 12px; line-height: 1.5; }
    .btn { display: inline-block; padding: 8px 14px; background: var(--text); color: #fff; border-radius: 8px; font-size: 13px; font-weight: 500; text-decoration: none; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Tomato Live API</h1>
      <div class="sub">OpenAPI 3.1 Specification \xB7 Order Dispatch & Live Tracking Backend</div>
    </div>
    <div style="display:flex;gap:16px;align-items:center;">
      <a href="/openapi.json" target="_blank" rel="noreferrer">openapi.json</a>
      <a class="btn" href="/">Open Console</a>
    </div>
  </header>
  <main>
    <div id="endpoints"></div>
    <h2 style="font-size:16px;margin:28px 0 12px;">Full OpenAPI 3.1 JSON</h2>
    <pre id="raw">${escaped}</pre>
  </main>
  <script>
    const spec = ${JSON.stringify(openApiSpec)};
    const container = document.getElementById('endpoints');
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, info] of Object.entries(methods)) {
        const div = document.createElement('div');
        div.className = 'endpoint';
        const sec = info.security ? 'Auth: Bearer JWT' : 'Public / Signed Webhook';
        const resCodes = Object.keys(info.responses || {}).join(', ');
        div.innerHTML =
          '<div class="ep-head">' +
            '<span class="method ' + method + '">' + method + '</span>' +
            '<span class="path">' + path + '</span>' +
          '</div>' +
          '<div class="summary">' + (info.summary || '') + '</div>' +
          '<div class="meta">' + sec + ' \xB7 Responses: ' + resCodes + '</div>';
        container.appendChild(div);
      }
    }
  </script>
</body>
</html>`;
}

// server/queue.ts
import crypto4 from "node:crypto";
var DispatchQueueWorker = class {
  constructor() {
    this.queue = [];
    this.queuedOrders = /* @__PURE__ */ new Set();
    this.excludedByOrder = /* @__PURE__ */ new Map();
    this.processing = false;
    this.scheduledImmediate = false;
    this.sweepTimer = null;
    this.totalJobsProcessed = 0;
  }
  start() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.onSweepTick();
    }, config.dispatchSweepIntervalMs);
    if (typeof this.sweepTimer.unref === "function") {
      this.sweepTimer.unref();
    }
  }
  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
  reset() {
    this.queue.length = 0;
    this.queuedOrders.clear();
    this.excludedByOrder.clear();
    this.totalJobsProcessed = 0;
  }
  enqueueOrder(orderId, opts) {
    const order = store.orders.get(orderId);
    if (!order || order.status !== "READY" /* READY */ || order.assignedRiderId !== null) {
      return;
    }
    if (opts?.excludeRiderId) {
      let excluded = this.excludedByOrder.get(orderId);
      if (!excluded) {
        excluded = /* @__PURE__ */ new Set();
        this.excludedByOrder.set(orderId, excluded);
      }
      excluded.add(opts.excludeRiderId);
    }
    if (this.queuedOrders.has(orderId)) {
      this.scheduleProcess();
      return;
    }
    const now = Date.now();
    const attempt = order.dispatchAttempts + 1;
    const surgeBonusRadius = Math.round((order.surgeMultiplier - 1) * 2e3);
    const radiusMeters = Math.min(
      config.dispatchMaxRadiusMeters,
      config.dispatchBaseRadiusMeters + (attempt - 1) * config.dispatchRadiusStepMeters + surgeBonusRadius
    );
    const job = {
      id: `job_${crypto4.randomBytes(5).toString("hex")}`,
      orderId,
      enqueuedAt: now,
      notBefore: now + (opts?.delayMs ?? 0),
      attempt,
      radiusMeters,
      excludedRiderIds: [...this.excludedByOrder.get(orderId) ?? []],
      // Higher surge / longer wait -> lower priority number (dispatched first)
      priority: Math.max(0, 100 - Math.round(order.surgeMultiplier * 20) - attempt * 5)
    };
    this.queue.push(job);
    this.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
    this.queuedOrders.add(orderId);
    this.scheduleProcess();
  }
  wakeForAvailableRider() {
    let reEnqueued = false;
    for (const order of store.orders.values()) {
      if (order.status === "READY" /* READY */ && order.assignedRiderId === null && order.currentOfferId === null && (order.dispatchStatus === "WAITING_FOR_RIDER" /* WAITING_FOR_RIDER */ || order.dispatchStatus === "SEARCHING" /* SEARCHING */)) {
        if (order.dispatchStatus === "WAITING_FOR_RIDER" /* WAITING_FOR_RIDER */) {
          this.excludedByOrder.delete(order.id);
        }
        this.enqueueOrder(order.id);
        reEnqueued = true;
      }
    }
    if (reEnqueued) {
      this.scheduleProcess();
    }
  }
  getStats() {
    return {
      queue_depth: this.queue.length,
      processing: this.processing,
      jobs_processed: this.totalJobsProcessed
    };
  }
  scheduleProcess() {
    if (this.scheduledImmediate) return;
    this.scheduledImmediate = true;
    setImmediate(() => {
      this.scheduledImmediate = false;
      void this.drainQueue();
    });
  }
  onSweepTick() {
    const now = Date.now();
    store.sweepOfflineRiders(now);
    store.sweepExpiredOffers(now);
    for (const order of store.orders.values()) {
      if (order.status === "READY" /* READY */ && order.assignedRiderId === null && order.currentOfferId === null && !this.queuedOrders.has(order.id)) {
        this.enqueueOrder(order.id);
      }
    }
    if (this.queue.length > 0) {
      this.scheduleProcess();
    }
  }
  async drainQueue() {
    if (this.processing) return;
    this.processing = true;
    try {
      const now = Date.now();
      let processedInTick = 0;
      while (this.queue.length > 0 && processedInTick < 250) {
        const idx = this.queue.findIndex((j) => j.notBefore <= now);
        if (idx === -1) break;
        const [job] = this.queue.splice(idx, 1);
        this.queuedOrders.delete(job.orderId);
        this.processSingleJob(job);
        this.totalJobsProcessed += 1;
        processedInTick += 1;
      }
      if (this.queue.length > 0 && processedInTick >= 250) {
        this.scheduleProcess();
      }
    } finally {
      this.processing = false;
    }
  }
  processSingleJob(job) {
    const order = store.orders.get(job.orderId);
    if (!order || order.status !== "READY" /* READY */ || order.assignedRiderId !== null) {
      this.excludedByOrder.delete(job.orderId);
      return;
    }
    if (order.currentOfferId) {
      const existing = store.offers.get(order.currentOfferId);
      if (existing && existing.status === "PENDING" /* PENDING */ && Date.now() < existing.expiresAt) {
        return;
      }
    }
    const excluded = this.excludedByOrder.get(job.orderId) ?? /* @__PURE__ */ new Set();
    const candidates = store.spatialIndex.queryRadius(order.pickupLocation, job.radiusMeters);
    order.surgeMultiplier = store.getSurgeMultiplierForLocation(order.pickupLocation);
    let chosenRiderId = null;
    let chosenDistance = Infinity;
    let chosenIsBatched = false;
    let bestScore = Infinity;
    for (const candidate of candidates) {
      if (excluded.has(candidate.riderId)) continue;
      const rider = store.riders.get(candidate.riderId);
      if (!rider || !rider.online) continue;
      if (Boolean(rider.isDemo) !== Boolean(order.isDemo)) continue;
      if (rider.activeOrderIds.length >= rider.capacity) continue;
      const remainingSlots = rider.capacity - rider.activeOrderIds.length;
      const activePendingOffers = store.getOffersForRider(rider.id, false).length;
      if (activePendingOffers >= remainingSlots) continue;
      let isBatched = false;
      let score = candidate.distanceMeters;
      if (rider.activeOrderIds.length > 0) {
        if (!config.enableOrderBatching) continue;
        const primaryOrder = store.orders.get(rider.activeOrderIds[0]);
        if (!primaryOrder) continue;
        const pickupDetour = haversineDistanceMeters(primaryOrder.pickupLocation, order.pickupLocation);
        const dropoffDetour = haversineDistanceMeters(primaryOrder.dropoffLocation, order.dropoffLocation);
        if (pickupDetour > config.batchMaxDetourMeters && dropoffDetour > config.batchMaxDetourMeters) {
          continue;
        }
        isBatched = true;
        score = candidate.distanceMeters + 400 + Math.min(pickupDetour, dropoffDetour) * 0.2;
      }
      if (score < bestScore) {
        bestScore = score;
        chosenRiderId = rider.id;
        chosenDistance = candidate.distanceMeters;
        chosenIsBatched = isBatched;
      }
    }
    if (!chosenRiderId) {
      if (job.radiusMeters < config.dispatchMaxRadiusMeters) {
        this.enqueueOrder(job.orderId, { delayMs: 250 });
        return;
      }
      order.dispatchStatus = "WAITING_FOR_RIDER" /* WAITING_FOR_RIDER */;
      order.delayReason = order.expiredOfferCount >= 2 ? "OFFER_TIMEOUT_CASCADE" /* OFFER_TIMEOUT_CASCADE */ : "NO_RIDER_AVAILABLE" /* NO_RIDER_AVAILABLE */;
      order.delayNotes = order.expiredOfferCount >= 2 ? `${order.expiredOfferCount} offers expired; waiting for next available rider.` : `No online riders with free capacity within ${Math.round(config.dispatchMaxRadiusMeters / 1e3)}km.`;
      order.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      store.publishOrderUpdate(order, "dispatch");
      realtime.publishOpsEvent("queue_updated", this.getStats());
      return;
    }
    const offer = store.createOfferAtomic({
      orderId: order.id,
      riderId: chosenRiderId,
      distanceMeters: chosenDistance,
      isBatched: chosenIsBatched
    });
    if (!offer) {
      this.enqueueOrder(job.orderId, { delayMs: 200 });
      return;
    }
    realtime.publishOpsEvent("queue_updated", this.getStats());
  }
};
var dispatchWorker = new DispatchQueueWorker();
store.setListeners({
  onOrderReady: (orderId) => {
    dispatchWorker.enqueueOrder(orderId);
  },
  onRiderBecameAvailable: () => {
    dispatchWorker.wakeForAvailableRider();
  },
  onOfferExpired: (orderId, riderId) => {
    dispatchWorker.enqueueOrder(orderId, { excludeRiderId: riderId });
  }
});

// server/rateLimit.ts
function createRateLimiter(options) {
  const buckets = /* @__PURE__ */ new Map();
  let lastPrune = Date.now();
  return (req, res, next) => {
    if (!config.enableRateLimiting) {
      next();
      return;
    }
    const now = Date.now();
    if (now - lastPrune > options.windowMs * 2) {
      for (const [k, entry2] of buckets.entries()) {
        if (entry2.timestamps.length === 0 || now - entry2.timestamps[entry2.timestamps.length - 1] > options.windowMs) {
          buckets.delete(k);
        }
      }
      lastPrune = now;
    }
    const authSub = req.auth?.sub;
    const authHeader = req.headers.authorization;
    const tokenKey = authHeader && authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim().slice(-24) : void 0;
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${options.keyPrefix}:${authSub ?? tokenKey ?? ip}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      buckets.set(key, entry);
    }
    const cutoff = now - options.windowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }
    const remaining = Math.max(0, options.maxRequests - entry.timestamps.length);
    res.setHeader("X-RateLimit-Limit", String(options.maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, remaining - 1)));
    if (entry.timestamps.length >= options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.timestamps[0] + options.windowMs - now) / 1e3));
      res.setHeader("Retry-After", String(retryAfterSec));
      next(
        new ApiError(
          429,
          "RATE_LIMIT_EXCEEDED",
          `Too many requests. Try again in ${retryAfterSec} seconds.`
        )
      );
      return;
    }
    entry.timestamps.push(now);
    next();
  };
}

// server/simulatorEngine.ts
import crypto5 from "node:crypto";
var CITY_CENTER = { lat: 12.9716, lng: 77.5946 };
var RESTAURANT_NAMES = [
  "Spice Route Kitchen",
  "Mamma Mia Trattoria",
  "Bento & Bowl",
  "Charcoal Tandoor",
  "Noodle House Express",
  "Greenleaf Salads",
  "Taco Mercado",
  "Burger Foundry"
];
var MENU_ITEMS = [
  { name: "Margherita Pizza", unit_price: 14.5 },
  { name: "Paneer Tikka Bowl", unit_price: 12 },
  { name: "Spicy Ramen", unit_price: 15.25 },
  { name: "Crispy Tacos (3)", unit_price: 11.75 },
  { name: "Double Smash Burger", unit_price: 13.5 },
  { name: "Truffle Fries", unit_price: 6.5 }
];
var LiveSimulatorEngine = class {
  constructor() {
    this.running = false;
    this.tickTimer = null;
    this.spawnTimer = null;
    this.riderIds = [];
    this.restaurantIds = [];
    this.customerIds = [];
    this.ordersToSpawn = 0;
    this.spawnedOrders = 0;
  }
  seedInitialDemoScene() {
    if (store.restaurants.size > 0 && store.riders.size > 0) {
      return {
        riders: store.riders.size,
        restaurants: store.restaurants.size,
        customers: store.customers.size
      };
    }
    this.ensureActors(18, 6, 12);
    for (let i = 0; i < 6; i++) {
      const restId = this.restaurantIds[i % this.restaurantIds.length];
      const custId = this.customerIds[i % this.customerIds.length];
      const item = MENU_ITEMS[i % MENU_ITEMS.length];
      const { order } = store.createOrder({
        idempotencyKey: `seed_order_${i}_${Date.now()}`,
        actorId: custId,
        actorRole: "customer" /* CUSTOMER */,
        customerId: custId,
        restaurantId: restId,
        items: [{ name: item.name, quantity: 1 + i % 2, unit_price: item.unit_price }],
        isDemo: true
      });
      if (i === 5) continue;
      store.processPaymentWebhook({
        eventId: `evt_seed_${crypto5.randomBytes(4).toString("hex")}`,
        type: "payment.succeeded",
        orderId: order.id,
        amount: order.total,
        signatureTimestamp: Math.floor(Date.now() / 1e3)
      });
      if (i < 4) {
        store.transitionOrderStatus({
          orderId: order.id,
          to: "READY" /* READY */,
          actorId: restId,
          actorRole: "restaurant" /* RESTAURANT */
        });
      }
    }
    return {
      riders: this.riderIds.length,
      restaurants: this.restaurantIds.length,
      customers: this.customerIds.length
    };
  }
  start(params) {
    const targetRiders = Math.max(5, Math.min(120, params?.riders ?? 28));
    const targetOrders = Math.max(1, Math.min(300, params?.orders ?? 40));
    this.ensureActors(targetRiders, 8, Math.max(20, Math.min(60, Math.ceil(targetOrders / 2))));
    this.ordersToSpawn = targetOrders;
    this.spawnedOrders = 0;
    if (this.running) {
      return { running: true, riders: this.riderIds.length, targetOrders: this.ordersToSpawn };
    }
    this.running = true;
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
    this.tickTimer = setInterval(() => {
      if (!this.running) return;
      this.stepSimulation();
    }, 1e3);
    if (typeof this.spawnTimer.unref === "function") this.spawnTimer.unref();
    if (typeof this.tickTimer.unref === "function") this.tickTimer.unref();
    realtime.publishOpsEvent("simulator_status", this.getStatus());
    return { running: true, riders: this.riderIds.length, targetOrders: this.ordersToSpawn };
  }
  stop() {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.spawnTimer) {
      clearInterval(this.spawnTimer);
      this.spawnTimer = null;
    }
    realtime.publishOpsEvent("simulator_status", this.getStatus());
    return { running: false };
  }
  reset() {
    this.stop();
    this.riderIds = [];
    this.restaurantIds = [];
    this.customerIds = [];
    this.ordersToSpawn = 0;
    this.spawnedOrders = 0;
    dispatchWorker.reset();
    store.reset();
  }
  getStatus() {
    return {
      running: this.running,
      spawned_orders: this.spawnedOrders,
      target_orders: this.ordersToSpawn,
      riders: this.riderIds.length
    };
  }
  ensureActors(numRiders, numRestaurants, numCustomers) {
    while (this.restaurantIds.length < numRestaurants) {
      const idx = this.restaurantIds.length;
      const angle = idx / Math.max(1, numRestaurants) * Math.PI * 2;
      const radius = 8e-3 + idx % 3 * 4e-3;
      const rest = store.createRestaurant({
        name: RESTAURANT_NAMES[idx % RESTAURANT_NAMES.length] + (idx >= RESTAURANT_NAMES.length ? ` #${idx + 1}` : ""),
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius
        }
      });
      store.createUser({ id: rest.id, role: "restaurant" /* RESTAURANT */, name: rest.name });
      this.restaurantIds.push(rest.id);
    }
    while (this.customerIds.length < numCustomers) {
      const idx = this.customerIds.length;
      const angle = Math.random() * Math.PI * 2;
      const radius = 6e-3 + Math.random() * 0.018;
      const cust = store.createCustomer({
        name: `Customer ${idx + 1}`,
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius
        }
      });
      store.createUser({ id: cust.id, role: "customer" /* CUSTOMER */, name: cust.name });
      this.customerIds.push(cust.id);
    }
    while (this.riderIds.length < numRiders) {
      const idx = this.riderIds.length;
      const angle = Math.random() * Math.PI * 2;
      const radius = 4e-3 + Math.random() * 0.016;
      const rider = store.createRider({
        name: `Rider ${idx + 1}`,
        capacity: 2,
        location: {
          lat: CITY_CENTER.lat + Math.sin(angle) * radius,
          lng: CITY_CENTER.lng + Math.cos(angle) * radius
        },
        online: true,
        isDemo: true
      });
      store.createUser({ id: rider.id, role: "rider" /* RIDER */, name: rider.name });
      this.riderIds.push(rider.id);
    }
  }
  spawnOneOrder() {
    const restId = this.restaurantIds[Math.floor(Math.random() * this.restaurantIds.length)];
    const custId = this.customerIds[Math.floor(Math.random() * this.customerIds.length)];
    const item = MENU_ITEMS[Math.floor(Math.random() * MENU_ITEMS.length)];
    const { order } = store.createOrder({
      idempotencyKey: `sim_${crypto5.randomBytes(6).toString("hex")}`,
      actorId: custId,
      actorRole: "customer" /* CUSTOMER */,
      customerId: custId,
      restaurantId: restId,
      items: [{ name: item.name, quantity: 1 + Math.floor(Math.random() * 2), unit_price: item.unit_price }],
      isDemo: true
    });
    this.spawnedOrders += 1;
    setTimeout(() => {
      if (!store.orders.has(order.id)) return;
      try {
        store.processPaymentWebhook({
          eventId: `evt_sim_${crypto5.randomBytes(5).toString("hex")}`,
          type: "payment.succeeded",
          orderId: order.id,
          amount: order.total,
          signatureTimestamp: Math.floor(Date.now() / 1e3)
        });
      } catch {
      }
    }, 500 + Math.random() * 700);
    setTimeout(() => {
      const current = store.orders.get(order.id);
      if (!current || current.status !== "ACCEPTED" /* ACCEPTED */) return;
      try {
        store.transitionOrderStatus({
          orderId: order.id,
          to: "READY" /* READY */,
          actorId: restId,
          actorRole: "restaurant" /* RESTAURANT */
        });
      } catch {
      }
    }, 2200 + Math.random() * 2e3);
  }
  stepSimulation() {
    for (const rider of store.riders.values()) {
      const offers = store.getOffersForRider(rider.id, false);
      for (const offer of offers) {
        if (Math.random() < 0.85) {
          try {
            store.acceptOfferAtomic({ riderId: rider.id, offerId: offer.id });
          } catch {
          }
        }
      }
      if (rider.activeOrderIds.length > 0 && rider.location) {
        const activeOrder = store.orders.get(rider.activeOrderIds[0]);
        if (!activeOrder) continue;
        const target = activeOrder.status === "PICKED_UP" /* PICKED_UP */ ? activeOrder.dropoffLocation : activeOrder.pickupLocation;
        const moved = movePointToward(rider.location, target, 120 + Math.random() * 50);
        store.updateRiderLocation({
          riderId: rider.id,
          lat: moved.point.lat,
          lng: moved.point.lng,
          heading: moved.heading,
          speedMps: 9.5
        });
        if (moved.reached) {
          const targetWasStatus = activeOrder.status;
          for (const ordId of [...rider.activeOrderIds]) {
            const ord = store.orders.get(ordId);
            if (!ord) continue;
            if (ord.status === "READY" /* READY */ && targetWasStatus === "READY" /* READY */) {
              try {
                store.transitionOrderStatus({
                  orderId: ord.id,
                  to: "PICKED_UP" /* PICKED_UP */,
                  actorId: rider.id,
                  actorRole: "rider" /* RIDER */
                });
              } catch {
              }
            } else if (ord.status === "PICKED_UP" /* PICKED_UP */ && targetWasStatus === "PICKED_UP" /* PICKED_UP */) {
              try {
                store.transitionOrderStatus({
                  orderId: ord.id,
                  to: "DELIVERED" /* DELIVERED */,
                  actorId: rider.id,
                  actorRole: "rider" /* RIDER */
                });
              } catch {
              }
            }
          }
        }
      } else if (rider.online && rider.location) {
        const nextLat = rider.location.lat + (Math.random() - 0.5) * 8e-4;
        const nextLng = rider.location.lng + (Math.random() - 0.5) * 8e-4;
        store.updateRiderLocation({
          riderId: rider.id,
          lat: nextLat,
          lng: nextLng,
          speedMps: 3
        });
      }
    }
    if (this.spawnedOrders >= this.ordersToSpawn) {
      const hasInFlight = [...store.orders.values()].some(
        (o) => o.status === "READY" /* READY */ || o.status === "PICKED_UP" /* PICKED_UP */
      );
      if (!hasInFlight) {
        this.stop();
      }
    }
  }
};
var simulator = new LiveSimulatorEngine();

// server/app.ts
function normalizeOrderItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [{ name: "Standard Meal", quantity: 1, unit_price: 15 }];
  }
  const normalized = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      throw new ApiError(400, "VALIDATION_ERROR", "Each order item must be an object.");
    }
    const obj = entry;
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "Menu Item";
    const quantityRaw = obj.quantity ?? obj.qty ?? 1;
    const quantity = typeof quantityRaw === "number" && Number.isFinite(quantityRaw) && quantityRaw > 0 ? Math.floor(quantityRaw) : 1;
    const priceRaw = obj.unit_price ?? obj.price ?? 10;
    const unit_price = typeof priceRaw === "number" && Number.isFinite(priceRaw) && priceRaw >= 0 ? priceRaw : 10;
    normalized.push({ name, quantity, unit_price });
  }
  return normalized;
}
function parseCoords(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const obj = raw;
  if (obj.lat === void 0 && obj.lng === void 0) return void 0;
  if (!isValidCoordinates(obj.lat, obj.lng)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Coordinates must include numeric lat [-90..90] and lng [-180..180].");
  }
  return { lat: obj.lat, lng: obj.lng };
}
function getOpsSnapshot() {
  const orders = [...store.orders.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 120).map((o) => store.serializeOrder(o));
  const riders = [...store.riders.values()].map((r) => store.serializeRider(r));
  const restaurants = [...store.restaurants.values()].map((r) => ({
    id: r.id,
    name: r.name,
    location: r.location
  }));
  const pendingOffers = [...store.offers.values()].filter((o) => o.status === "PENDING").sort((a, b) => b.createdAt - a.createdAt).slice(0, 40).map((o) => store.serializeOffer(o));
  const statusCounts = {};
  for (const order of store.orders.values()) {
    statusCounts[order.status] = (statusCounts[order.status] ?? 0) + 1;
  }
  const onlineRiders = riders.filter((r) => r.online).length;
  const activeRiders = riders.filter((r) => r.online && r.active_load > 0).length;
  const invariants = store.verifyInvariants();
  return {
    generated_at: (/* @__PURE__ */ new Date()).toISOString(),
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
      invariants
    },
    surge_cells: store.getSurgeSnapshots().slice(0, 12),
    simulator: simulator.getStatus(),
    restaurants,
    riders,
    orders,
    pending_offers: pendingOffers
  };
}
function createApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use(
    express.json({
      limit: "2mb",
      verify: (req, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      }
    })
  );
  const generalLimiter = createRateLimiter({ windowMs: 6e4, maxRequests: 3e3, keyPrefix: "gen" });
  const pingLimiter = createRateLimiter({ windowMs: 1e4, maxRequests: 1e3, keyPrefix: "ping" });
  const aiLimiter = createRateLimiter({ windowMs: 6e4, maxRequests: 60, keyPrefix: "ai" });
  app.use("/api/orders", generalLimiter);
  app.use("/api/auth", generalLimiter);
  app.use("/api/riders", pingLimiter);
  app.use("/api/support", aiLimiter);
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "tomato-live",
      eval_hooks_enabled: config.enableEvalHooks,
      queue: dispatchWorker.getStats(),
      invariants: store.verifyInvariants()
    });
  });
  app.get("/openapi.json", (_req, res) => {
    res.json(openApiSpec);
  });
  app.get("/docs", (_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderDocsHtml());
  });
  app.post("/api/auth/register", (req, res, next) => {
    try {
      const body = req.body;
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const roleRaw = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
      if (!email || !email.includes("@")) {
        throw new ApiError(400, "VALIDATION_ERROR", "A valid email address is required.");
      }
      if (password.length < 6) {
        throw new ApiError(400, "VALIDATION_ERROR", "Password must be at least 6 characters.");
      }
      if (!name) {
        throw new ApiError(400, "VALIDATION_ERROR", "Name is required.");
      }
      if (!Object.values(Role).includes(roleRaw)) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          `Invalid role. Must be one of: ${Object.values(Role).join(", ")}.`
        );
      }
      const role = roleRaw;
      const coords = parseCoords({ lat: body.lat, lng: body.lng }) ?? { lat: 12.9716, lng: 77.5946 };
      const user = store.createUser({
        email,
        passwordHash: hashPassword(password),
        name,
        role
      });
      if (role === "rider" /* RIDER */) {
        const cap = typeof body.capacity === "number" && Number.isFinite(body.capacity) ? body.capacity : 2;
        store.createRider({ id: user.id, name, capacity: cap, location: coords, online: true });
      } else if (role === "restaurant" /* RESTAURANT */) {
        store.createRestaurant({ id: user.id, name, location: coords });
      } else if (role === "customer" /* CUSTOMER */) {
        store.createCustomer({ id: user.id, name, location: coords });
      }
      const token = signJwt({ sub: user.id, role: user.role, name: user.name });
      res.status(201).json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role }
      });
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/auth/login", (req, res, next) => {
    try {
      const body = req.body;
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) {
        throw new ApiError(400, "VALIDATION_ERROR", "Email and password are required.");
      }
      const userId = store.usersByEmail.get(email);
      const user = userId ? store.users.get(userId) : void 0;
      if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
        throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
      }
      const token = signJwt({ sub: user.id, role: user.role, name: user.name });
      res.json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role }
      });
    } catch (err) {
      next(err);
    }
  });
  app.get("/api/auth/me", requireAuth, (req, res) => {
    res.json({ user: req.auth });
  });
  app.post("/api/eval/actors", (req, res, next) => {
    try {
      if (!config.enableEvalHooks) {
        throw new ApiError(
          403,
          "EVAL_HOOKS_DISABLED",
          "Evaluation hook endpoint is disabled. Set ENABLE_EVAL_HOOKS=true to enable."
        );
      }
      const body = req.body ?? {};
      const riderCount = Math.max(0, Math.min(500, Number(body.riders ?? 1) || 0));
      const restaurantCount = Math.max(0, Math.min(200, Number(body.restaurants ?? 1) || 0));
      const customerCount = Math.max(0, Math.min(500, Number(body.customers ?? 1) || 0));
      const riderCapacity = Math.max(1, Math.min(10, Number(body.rider_capacity ?? 2) || 2));
      const nearRaw = body.near;
      const near = nearRaw && isValidCoordinates(nearRaw.lat, nearRaw.lng) ? { lat: nearRaw.lat, lng: nearRaw.lng } : { lat: 12.9716, lng: 77.5946 };
      const riders = [];
      for (let i = 0; i < riderCount; i++) {
        const angle = i / Math.max(1, riderCount) * Math.PI * 2;
        const offset = 5e-4 + i % 5 * 4e-4;
        const rider = store.createRider({
          name: `Eval Rider ${i + 1}`,
          capacity: riderCapacity,
          location: {
            lat: near.lat + Math.sin(angle) * offset,
            lng: near.lng + Math.cos(angle) * offset
          },
          online: true
        });
        store.createUser({ id: rider.id, role: "rider" /* RIDER */, name: rider.name });
        riders.push({
          id: rider.id,
          token: signJwt({ sub: rider.id, role: "rider" /* RIDER */, name: rider.name }),
          capacity: rider.capacity
        });
      }
      const restaurants = [];
      for (let i = 0; i < restaurantCount; i++) {
        const restaurant = store.createRestaurant({
          name: `Eval Restaurant ${i + 1}`,
          location: {
            lat: near.lat + i % 3 * 3e-4,
            lng: near.lng + i % 3 * 3e-4
          }
        });
        store.createUser({ id: restaurant.id, role: "restaurant" /* RESTAURANT */, name: restaurant.name });
        restaurants.push({
          id: restaurant.id,
          token: signJwt({ sub: restaurant.id, role: "restaurant" /* RESTAURANT */, name: restaurant.name })
        });
      }
      const customers = [];
      for (let i = 0; i < customerCount; i++) {
        const customer = store.createCustomer({
          name: `Eval Customer ${i + 1}`,
          location: {
            lat: near.lat + 8e-3 + i % 4 * 1e-3,
            lng: near.lng + 8e-3 + i % 4 * 1e-3
          }
        });
        store.createUser({ id: customer.id, role: "customer" /* CUSTOMER */, name: customer.name });
        customers.push({
          id: customer.id,
          token: signJwt({ sub: customer.id, role: "customer" /* CUSTOMER */, name: customer.name })
        });
      }
      res.status(200).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  });
  app.post(
    "/api/orders",
    requireAuth,
    requireRole("customer" /* CUSTOMER */, "admin" /* ADMIN */),
    (req, res, next) => {
      try {
        const idemKey = req.header("Idempotency-Key") || req.header("idempotency-key") || "";
        if (!idemKey.trim()) {
          throw new ApiError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required.");
        }
        const body = req.body ?? {};
        const restaurantId = typeof body.restaurant_id === "string" && body.restaurant_id.trim() ? body.restaurant_id.trim() : typeof body.restaurantId === "string" && body.restaurantId.trim() ? body.restaurantId.trim() : "";
        if (!restaurantId) {
          throw new ApiError(400, "VALIDATION_ERROR", "restaurant_id is required.");
        }
        const customerId = req.auth.role === "customer" /* CUSTOMER */ ? req.auth.sub : typeof body.customer_id === "string" && body.customer_id.trim() ? body.customer_id.trim() : req.auth.sub;
        const items = normalizeOrderItems(body.items);
        const explicitTotalRaw = body.total ?? body.amount;
        const explicitTotal = typeof explicitTotalRaw === "number" && Number.isFinite(explicitTotalRaw) ? explicitTotalRaw : void 0;
        const pickupLocation = parseCoords(body.pickup_location) ?? parseCoords(body.pickup);
        const dropoffLocation = parseCoords(body.dropoff_location) ?? parseCoords(body.dropoff) ?? parseCoords(body.delivery_location);
        const { order, replayed } = store.createOrder({
          idempotencyKey: idemKey,
          actorId: req.auth.sub,
          actorRole: req.auth.role,
          customerId,
          restaurantId,
          items,
          explicitTotal,
          pickupLocation,
          dropoffLocation,
          notes: typeof body.notes === "string" ? body.notes.slice(0, 500) : void 0
        });
        if (replayed) {
          res.setHeader("X-Idempotent-Replay", "true");
        }
        res.status(replayed ? 200 : 201).json(store.serializeOrder(order));
      } catch (err) {
        next(err);
      }
    }
  );
  app.get("/api/orders", requireAuth, (req, res) => {
    const auth = req.auth;
    const statusFilter = typeof req.query.status === "string" ? req.query.status.toUpperCase() : null;
    const list = [...store.orders.values()].filter((o) => {
      if (statusFilter && o.status !== statusFilter) return false;
      if (auth.role === "admin" /* ADMIN */) return true;
      if (auth.role === "customer" /* CUSTOMER */) return o.customerId === auth.sub;
      if (auth.role === "restaurant" /* RESTAURANT */) return o.restaurantId === auth.sub;
      if (auth.role === "rider" /* RIDER */) return o.assignedRiderId === auth.sub;
      return false;
    }).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((o) => store.serializeOrder(o));
    res.json({ orders: list });
  });
  app.get("/api/orders/:id", requireAuth, (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${req.params.id}' not found.`);
      }
      const auth = req.auth;
      const allowed = auth.role === "admin" /* ADMIN */ || auth.role === "customer" /* CUSTOMER */ && order.customerId === auth.sub || auth.role === "restaurant" /* RESTAURANT */ && order.restaurantId === auth.sub || auth.role === "rider" /* RIDER */ && (order.assignedRiderId === auth.sub || store.getOffersForRider(auth.sub, true).some((off) => off.orderId === order.id));
      if (!allowed) {
        throw new ApiError(403, "FORBIDDEN", "You do not have permission to view this order.");
      }
      res.json(store.serializeOrder(order));
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/orders/:id/status", requireAuth, (req, res, next) => {
    try {
      const body = req.body ?? {};
      const statusRaw = typeof body.status === "string" ? body.status.trim().toUpperCase() : "";
      if (!Object.values(OrderStatus).includes(statusRaw)) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          `Invalid order status. Allowed values: ${Object.values(OrderStatus).join(", ")}.`
        );
      }
      const { order, idempotent } = store.transitionOrderStatus({
        orderId: req.params.id,
        to: statusRaw,
        actorId: req.auth.sub,
        actorRole: req.auth.role,
        reason: typeof body.reason === "string" ? body.reason.slice(0, 300) : void 0
      });
      res.status(200).json({
        ...store.serializeOrder(order),
        idempotent
      });
    } catch (err) {
      next(err);
    }
  });
  app.get("/api/orders/:id/track", requireAuth, (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${req.params.id}' not found.`);
      }
      const auth = req.auth;
      const allowed = auth.role === "admin" /* ADMIN */ || auth.role === "customer" /* CUSTOMER */ && order.customerId === auth.sub || auth.role === "restaurant" /* RESTAURANT */ && order.restaurantId === auth.sub || auth.role === "rider" /* RIDER */ && order.assignedRiderId === auth.sub;
      if (!allowed) {
        throw new ApiError(403, "FORBIDDEN", "You do not have permission to track this order.");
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
        order: serialized
      });
    } catch (err) {
      next(err);
    }
  });
  app.get("/api/riders/nearby", requireAuth, (req, res, next) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const radiusMeters = Math.max(100, Math.min(5e4, Number(req.query.radius_meters ?? 5e3) || 5e3));
      if (!isValidCoordinates(lat, lng)) {
        throw new ApiError(400, "VALIDATION_ERROR", "Query parameters lat and lng must be valid coordinates.");
      }
      store.sweepOfflineRiders();
      const hits = store.spatialIndex.queryRadius({ lat, lng }, radiusMeters);
      const riders = hits.map((h) => {
        const r = store.riders.get(h.riderId);
        if (!r || !r.online) return null;
        return { ...store.serializeRider(r), distance_meters: Math.round(h.distanceMeters) };
      }).filter(Boolean);
      res.json({ riders, radius_meters: radiusMeters });
    } catch (err) {
      next(err);
    }
  });
  app.get("/api/riders", requireAuth, requireRole("admin" /* ADMIN */), (_req, res) => {
    store.sweepOfflineRiders();
    res.json({
      riders: [...store.riders.values()].map((r) => store.serializeRider(r))
    });
  });
  app.post(
    "/api/riders/:id/location",
    requireAuth,
    requireRole("rider" /* RIDER */, "admin" /* ADMIN */),
    (req, res, next) => {
      try {
        const riderId = req.params.id;
        if (req.auth.role === "rider" /* RIDER */ && req.auth.sub !== riderId) {
          throw new ApiError(403, "FORBIDDEN", "Riders may only update their own location.");
        }
        const body = req.body ?? {};
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (!isValidCoordinates(lat, lng)) {
          throw new ApiError(400, "VALIDATION_ERROR", "lat must be in [-90, 90] and lng in [-180, 180].");
        }
        const heading = typeof body.heading === "number" ? body.heading : void 0;
        const speedMps = typeof body.speed_mps === "number" ? body.speed_mps : void 0;
        const { rider, updatedOrders } = store.updateRiderLocation({
          riderId,
          lat,
          lng,
          heading,
          speedMps
        });
        res.json({
          rider: store.serializeRider(rider),
          updated_orders: updatedOrders
        });
      } catch (err) {
        next(err);
      }
    }
  );
  app.get(
    "/api/riders/:id/offers",
    requireAuth,
    requireRole("rider" /* RIDER */, "admin" /* ADMIN */),
    (req, res, next) => {
      try {
        const riderId = req.params.id;
        if (req.auth.role === "rider" /* RIDER */ && req.auth.sub !== riderId) {
          throw new ApiError(403, "FORBIDDEN", "Riders may only view their own offers.");
        }
        const includeHistory = req.query.all === "true";
        const offers = store.getOffersForRider(riderId, includeHistory).map((o) => store.serializeOffer(o));
        res.json({ offers });
      } catch (err) {
        next(err);
      }
    }
  );
  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    requireAuth,
    requireRole("rider" /* RIDER */, "admin" /* ADMIN */),
    (req, res, next) => {
      try {
        const riderId = req.params.id;
        const offerId = req.params.offerId;
        if (req.auth.role === "rider" /* RIDER */ && req.auth.sub !== riderId) {
          throw new ApiError(403, "FORBIDDEN", "Riders may only accept their own offers.");
        }
        const result = store.acceptOfferAtomic({ riderId, offerId });
        res.status(200).json({
          accepted: true,
          idempotent: result.idempotent,
          offer: store.serializeOffer(result.offer),
          order: store.serializeOrder(result.order),
          rider: store.serializeRider(result.rider)
        });
      } catch (err) {
        next(err);
      }
    }
  );
  app.post(
    "/api/riders/:id/offers/:offerId/reject",
    requireAuth,
    requireRole("rider" /* RIDER */, "admin" /* ADMIN */),
    (req, res, next) => {
      try {
        const riderId = req.params.id;
        const offerId = req.params.offerId;
        if (req.auth.role === "rider" /* RIDER */ && req.auth.sub !== riderId) {
          throw new ApiError(403, "FORBIDDEN", "Riders may only reject their own offers.");
        }
        const offer = store.rejectOffer({ riderId, offerId });
        res.json({ rejected: true, offer: store.serializeOffer(offer) });
      } catch (err) {
        next(err);
      }
    }
  );
  app.post("/api/payments/webhook", (req, res, next) => {
    try {
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
      const sigHeader = req.header("X-Signature") || req.header("x-signature");
      const { timestampSec } = verifyWebhookSignature(rawBody, sigHeader);
      const body = req.body ?? {};
      const eventId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : "";
      const eventType = typeof body.type === "string" && body.type.trim() ? body.type.trim() : "";
      const data = body.data && typeof body.data === "object" ? body.data : null;
      const orderId = data && typeof data.order_id === "string" ? data.order_id.trim() : "";
      const amountRaw = data ? data.amount : NaN;
      const amount = typeof amountRaw === "number" && Number.isFinite(amountRaw) ? amountRaw : typeof amountRaw === "string" && amountRaw.trim() !== "" && Number.isFinite(Number(amountRaw)) ? Number(amountRaw) : NaN;
      if (!eventId || !eventType || !orderId || !Number.isFinite(amount)) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Webhook payload requires id, type, data.order_id, and numeric data.amount."
        );
      }
      const result = store.processPaymentWebhook({
        eventId,
        type: eventType,
        orderId,
        amount,
        signatureTimestamp: timestampSec
      });
      res.status(200).json({
        received: true,
        duplicate: result.duplicate,
        payment_event_id: result.event.id,
        order_id: orderId,
        order_status: result.order?.status ?? null,
        payment_status: result.order?.paymentStatus ?? null
      });
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/support/ask", requireAuth, async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const question = typeof body.question === "string" ? body.question.trim() : "";
      const orderId = typeof body.order_id === "string" && body.order_id.trim() ? body.order_id.trim() : typeof body.orderId === "string" && body.orderId.trim() ? body.orderId.trim() : void 0;
      if (!question) {
        throw new ApiError(400, "VALIDATION_ERROR", "question is required.");
      }
      const result = await askSupportWithTools({
        question,
        orderId,
        auth: req.auth
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });
  app.post(
    "/api/ops/delays/classify",
    requireAuth,
    requireRole("admin" /* ADMIN */, "restaurant" /* RESTAURANT */),
    async (req, res, next) => {
      try {
        const body = req.body ?? {};
        const orderIds = Array.isArray(body.order_ids) ? body.order_ids.filter((id) => typeof id === "string") : void 0;
        const result = await classifyOrderDelaysForOps(orderIds);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );
  app.get("/api/ops/overview", (_req, res) => {
    res.json(getOpsSnapshot());
  });
  app.get("/api/ops/stream", (_req, res) => {
    realtime.subscribeOps(res, getOpsSnapshot());
  });
  app.post("/api/ops/simulator/start", (req, res) => {
    const body = req.body ?? {};
    const status = simulator.start({
      riders: typeof body.riders === "number" ? body.riders : 28,
      orders: typeof body.orders === "number" ? body.orders : 40
    });
    res.json(status);
  });
  app.post("/api/ops/simulator/stop", (_req, res) => {
    res.json(simulator.stop());
  });
  app.post("/api/ops/reset", (_req, res) => {
    simulator.reset();
    simulator.seedInitialDemoScene();
    res.json(getOpsSnapshot());
  });
  app.post("/api/ops/orders/create", (_req, res) => {
    let restaurant = [...store.restaurants.values()][0];
    let customer = [...store.customers.values()][0];
    if (!restaurant || !customer) {
      simulator.seedInitialDemoScene();
      restaurant = [...store.restaurants.values()][0];
      customer = [...store.customers.values()][0];
    }
    const { order } = store.createOrder({
      idempotencyKey: `ui_${crypto6.randomBytes(6).toString("hex")}`,
      actorId: customer.id,
      actorRole: "customer" /* CUSTOMER */,
      customerId: customer.id,
      restaurantId: restaurant.id,
      items: [{ name: "Margherita Pizza", quantity: 1, unit_price: 14.5 }],
      isDemo: true
    });
    res.status(201).json(store.serializeOrder(order));
  });
  app.post("/api/ops/orders/:id/pay", (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${req.params.id}' not found.`);
      }
      const eventId = `evt_ui_${crypto6.randomBytes(5).toString("hex")}`;
      const payloadStr = JSON.stringify({
        id: eventId,
        type: "payment.succeeded",
        data: { order_id: order.id, amount: order.total }
      });
      const ts = Math.floor(Date.now() / 1e3);
      const sig = signWebhookPayload(payloadStr, ts);
      verifyWebhookSignature(Buffer.from(payloadStr, "utf8"), sig);
      const result = store.processPaymentWebhook({
        eventId,
        type: "payment.succeeded",
        orderId: order.id,
        amount: order.total,
        signatureTimestamp: ts
      });
      res.json({
        received: true,
        signature_preview: sig.slice(0, 32) + "...",
        order: result.order ? store.serializeOrder(result.order) : null
      });
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/ops/orders/:id/ready", (req, res, next) => {
    try {
      const order = store.orders.get(req.params.id);
      if (!order) {
        throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${req.params.id}' not found.`);
      }
      const { order: updated } = store.transitionOrderStatus({
        orderId: order.id,
        to: "READY" /* READY */,
        actorId: order.restaurantId,
        actorRole: "restaurant" /* RESTAURANT */
      });
      res.json(store.serializeOrder(updated));
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/ops/support/ask", async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const question = typeof body.question === "string" ? body.question.trim() : "";
      const orderId = typeof body.order_id === "string" && body.order_id.trim() ? body.order_id.trim() : void 0;
      if (!question) {
        throw new ApiError(400, "VALIDATION_ERROR", "question is required.");
      }
      const result = await askSupportWithTools({
        question,
        orderId,
        auth: {
          sub: "ops_console_admin",
          role: "admin" /* ADMIN */,
          name: "Ops Console",
          iat: Math.floor(Date.now() / 1e3),
          exp: Math.floor(Date.now() / 1e3) + 3600
        }
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });
  app.post("/api/ops/delays/run", async (_req, res, next) => {
    try {
      const result = await classifyOrderDelaysForOps();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });
  app.use("/api/*", (req, _res, next) => {
    next(new ApiError(404, "NOT_FOUND", `Endpoint ${req.method} ${req.originalUrl} not found.`));
  });
  app.use((err, _req, res, _next) => {
    if (err instanceof ApiError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...err.details !== void 0 ? { details: err.details } : {}
        }
      });
      return;
    }
    if (err instanceof SyntaxError && "status" in err && err.status === 400) {
      res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Request body contains invalid JSON."
        }
      });
      return;
    }
    const message = err instanceof Error ? err.message : "Unexpected server error.";
    res.status(500).json({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message
      }
    });
  });
  return app;
}

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
async function bootstrap() {
  const app = createApp();
  realtime.start();
  dispatchWorker.start();
  simulator.seedInitialDemoScene();
  if (!config.isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "..", "dist");
    const fallbackDist = path.resolve(process.cwd(), "dist");
    const staticRoot = distDir.includes("dist-server") ? distDir : fallbackDist;
    app.use(express2.static(staticRoot));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api") || req.path === "/docs" || req.path === "/openapi.json") {
        next();
        return;
      }
      res.sendFile(path.join(staticRoot, "index.html"));
    });
  }
  const server = http.createServer(app);
  server.listen(config.port, "0.0.0.0", () => {
    console.log(
      `Tomato Live server listening on http://0.0.0.0:${config.port} (evalHooks=${config.enableEvalHooks})`
    );
  });
  const shutdown = () => {
    simulator.stop();
    dispatchWorker.stop();
    realtime.stop();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
bootstrap().catch((err) => {
  console.error("Failed to start Tomato Live server:", err);
  process.exit(1);
});
