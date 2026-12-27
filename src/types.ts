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
  from: string | null;
  to: string;
  at: string;
  actor_id: string;
  actor_role: string;
  reason?: string;
}

export interface OrderView {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: OrderItem[];
  total: number;
  currency: string;
  status: string;
  allowed_next_statuses: string[];
  payment_status: string;
  payment_event_id: string | null;
  dispatch_status: string;
  rider_id: string | null;
  current_offer_id: string | null;
  batched_with_order_id: string | null;
  surge_multiplier: number;
  pickup_location: Coordinates;
  dropoff_location: Coordinates;
  rider_location: Coordinates | null;
  eta_seconds: number | null;
  distance_remaining_meters: number | null;
  delay_reason: string | null;
  delay_notes: string | null;
  dispatch_attempts: number;
  expired_offer_count: number;
  rejected_offer_count: number;
  created_at: string;
  updated_at: string;
  history: StatusTransitionEvent[];
}

export interface RiderView {
  id: string;
  name: string;
  capacity: number;
  active_order_ids: string[];
  active_load: number;
  available_capacity: number;
  pending_offers: number;
  location: Coordinates | null;
  heading: number;
  speed_mps: number;
  online: boolean;
  last_ping_at: string | null;
  seconds_since_ping: number | null;
  total_pings: number;
  completed_deliveries: number;
  cell_key: string | null;
}

export interface RestaurantView {
  id: string;
  name: string;
  location: Coordinates;
}

export interface OfferView {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  is_batched: boolean;
  distance_meters: number;
  estimated_eta_seconds: number;
  surge_multiplier: number;
  created_at: string;
  expires_at: string;
  seconds_remaining: number;
}

export interface SurgeCellView {
  cellKey: string;
  center: Coordinates;
  activeOrders: number;
  availableRiders: number;
  surgeMultiplier: number;
}

export interface OpsOverview {
  generated_at: string;
  metrics: {
    total_orders: number;
    status_counts: Record<string, number>;
    total_riders: number;
    online_riders: number;
    active_riders: number;
    offline_riders: number;
    pending_offers: number;
    queue: {
      queue_depth: number;
      processing: boolean;
      jobs_processed: number;
    };
    spatial_cells: number;
    location_writes: number;
    dispatches_assigned: number;
    batched_assignments: number;
    double_assignment_blocked: number;
    capacity_overflow_blocked: number;
    expired_offers: number;
    late_accepts_blocked: number;
    duplicate_webhooks_blocked: number;
    idempotent_order_replays: number;
    sse: {
      orderStreams: number;
      opsStreams: number;
    };
    invariants: {
      ok: boolean;
      doubleAssignments: string[];
      capacityViolations: string[];
    };
  };
  surge_cells: SurgeCellView[];
  simulator: {
    running: boolean;
    spawned_orders: number;
    target_orders: number;
    riders: number;
  };
  restaurants: RestaurantView[];
  riders: RiderView[];
  orders: OrderView[];
  pending_offers: OfferView[];
}

export interface DelayClassificationView {
  order_id: string;
  status: string;
  delay_reason: string;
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

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  order_status: string | null;
  status: string | null;
  payment_status: string | null;
  dispatch_status: string | null;
  eta_seconds: number | null;
  delay_classification: DelayClassificationView | null;
  tool_calls: Array<{
    name: string;
    arguments: Record<string, unknown>;
    result: Record<string, unknown>;
  }>;
  grounded: boolean;
}
