export enum Role {
  CUSTOMER = 'customer',
  RESTAURANT = 'restaurant',
  RIDER = 'rider',
  ADMIN = 'admin',
}

export enum OrderStatus {
  PLACED = 'PLACED',
  ACCEPTED = 'ACCEPTED',
  READY = 'READY',
  PICKED_UP = 'PICKED_UP',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  SUCCEEDED = 'SUCCEEDED',
  FAILED = 'FAILED',
}

export enum DispatchStatus {
  UNASSIGNED = 'UNASSIGNED',
  SEARCHING = 'SEARCHING',
  OFFERED = 'OFFERED',
  ASSIGNED = 'ASSIGNED',
  WAITING_FOR_RIDER = 'WAITING_FOR_RIDER',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

export enum OfferStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
}

export enum DelayReason {
  ON_TIME = 'ON_TIME',
  PAYMENT_PENDING = 'PAYMENT_PENDING',
  RESTAURANT_PREP_DELAY = 'RESTAURANT_PREP_DELAY',
  NO_RIDER_AVAILABLE = 'NO_RIDER_AVAILABLE',
  OFFER_TIMEOUT_CASCADE = 'OFFER_TIMEOUT_CASCADE',
  RIDER_OFFLINE_OR_SILENT = 'RIDER_OFFLINE_OR_SILENT',
  HIGH_SURGE_DEMAND = 'HIGH_SURGE_DEMAND',
  TRANSIT_SLOWDOWN = 'TRANSIT_SLOWDOWN',
  CANCELLED = 'CANCELLED',
}

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface StatusTransitionEvent {
  from: OrderStatus | null;
  to: OrderStatus;
  at: string;
  actor_id: string;
  actor_role: Role | 'system' | 'webhook';
  reason?: string;
}

export interface ActorUser {
  id: string;
  role: Role;
  name: string;
  email?: string;
  passwordHash?: string;
  createdAt: string;
}

export interface RiderRecord {
  id: string;
  name: string;
  capacity: number;
  activeOrderIds: string[];
  location: Coordinates | null;
  heading: number;
  speedMps: number;
  online: boolean;
  lastPingAt: number | null; // epoch ms
  totalPings: number;
  completedDeliveries: number;
  cellKey: string | null;
  isDemo?: boolean;
  createdAt: string;
}

export interface RestaurantRecord {
  id: string;
  name: string;
  location: Coordinates;
  avgPrepMinutes: number;
  createdAt: string;
}

export interface CustomerRecord {
  id: string;
  name: string;
  location: Coordinates;
  createdAt: string;
}

export interface OrderRecord {
  id: string;
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  total: number;
  currency: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentEventId: string | null;
  dispatchStatus: DispatchStatus;
  assignedRiderId: string | null;
  currentOfferId: string | null;
  batchedWithOrderId: string | null;
  surgeMultiplier: number;
  pickupLocation: Coordinates;
  dropoffLocation: Coordinates;
  etaSeconds: number | null;
  distanceRemainingMeters: number | null;
  delayReason: DelayReason | null;
  delayNotes: string | null;
  notes?: string;
  isDemo?: boolean;
  dispatchAttempts: number;
  expiredOfferCount: number;
  rejectedOfferCount: number;
  createdAt: string;
  updatedAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  assignedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  history: StatusTransitionEvent[];
}

export interface DispatchOffer {
  id: string;
  orderId: string;
  riderId: string;
  status: OfferStatus;
  isBatched: boolean;
  distanceMeters: number;
  estimatedEtaSeconds: number;
  surgeMultiplier: number;
  createdAt: number; // epoch ms
  expiresAt: number; // epoch ms
  respondedAt: number | null;
}

export interface PaymentEventRecord {
  id: string;
  type: string;
  orderId: string;
  amount: number;
  receivedAt: string;
  signatureTimestamp: number;
}

export interface IdempotencyRecord {
  key: string;
  actorId: string;
  payloadHash: string;
  orderId: string;
  createdAt: string;
}

export interface DispatchJob {
  id: string;
  orderId: string;
  enqueuedAt: number;
  notBefore: number;
  attempt: number;
  radiusMeters: number;
  excludedRiderIds: string[];
  priority: number; // lower is higher priority
}

export interface SurgeCellSnapshot {
  cellKey: string;
  center: Coordinates;
  activeOrders: number;
  availableRiders: number;
  surgeMultiplier: number;
}

export interface DelayClassification {
  order_id: string;
  status: OrderStatus;
  delay_reason: DelayReason;
  is_delayed: boolean;
  severity: 'none' | 'low' | 'medium' | 'high';
  elapsed_seconds: number;
  prep_seconds: number | null;
  dispatch_wait_seconds: number | null;
  transit_seconds: number | null;
  expired_offers: number;
  surge_multiplier: number;
  explanation: string;
  recommended_action: string;
}

export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface AuthClaims {
  sub: string;
  role: Role;
  name: string;
  iat: number;
  exp: number;
}

export interface RequestWithAuth {
  auth?: AuthClaims;
  rawBody?: Buffer;
}
