import { ApiError, OrderStatus, PaymentStatus, Role } from './types.ts';

/**
 * Strict finite state machine for orders:
 * PLACED -> ACCEPTED (payment required) | CANCELLED
 * ACCEPTED -> READY | CANCELLED
 * READY -> PICKED_UP (assigned rider required) | CANCELLED (restaurant/admin only)
 * PICKED_UP -> DELIVERED
 * DELIVERED -> (terminal)
 * CANCELLED -> (terminal)
 */
const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PLACED]: [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
  [OrderStatus.ACCEPTED]: [OrderStatus.READY, OrderStatus.CANCELLED],
  [OrderStatus.READY]: [OrderStatus.PICKED_UP, OrderStatus.CANCELLED],
  [OrderStatus.PICKED_UP]: [OrderStatus.DELIVERED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.CANCELLED]: [],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return LEGAL_TRANSITIONS[from]?.includes(to) ?? false;
}

export function getAllowedNextStatuses(from: OrderStatus): OrderStatus[] {
  return [...(LEGAL_TRANSITIONS[from] ?? [])];
}

export function assertValidStatusTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  paymentStatus: PaymentStatus;
  actorRole: Role | 'system' | 'webhook';
  hasAssignedRider: boolean;
  isAssignedRider: boolean;
  isRestaurantOwner: boolean;
  isCustomerOwner: boolean;
}): { idempotent: boolean } {
  const { from, to, paymentStatus, actorRole, hasAssignedRider, isAssignedRider, isRestaurantOwner, isCustomerOwner } =
    params;

  // Idempotent repeat of ACCEPTED right after payment webhook auto-accept
  if (from === to) {
    if (to === OrderStatus.ACCEPTED && paymentStatus === PaymentStatus.SUCCEEDED) {
      return { idempotent: true };
    }
    throw new ApiError(
      409,
      'INVALID_STATE_TRANSITION',
      `Order is already in status ${from}.`
    );
  }

  if (!isLegalTransition(from, to)) {
    throw new ApiError(
      409,
      'ILLEGAL_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}. Allowed next states: ${
        getAllowedNextStatuses(from).join(', ') || 'none (terminal state)'
      }.`
    );
  }

  // Payment invariant: order may only be accepted after payment succeeds
  if (to === OrderStatus.ACCEPTED && paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new ApiError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds.'
    );
  }

  // Role authorization rules per transition
  if (actorRole === 'webhook') {
    if (to !== OrderStatus.ACCEPTED) {
      throw new ApiError(403, 'FORBIDDEN_TRANSITION', 'Webhook may only transition PLACED orders to ACCEPTED.');
    }
    return { idempotent: false };
  }

  if (actorRole === 'system' || actorRole === Role.ADMIN) {
    if (to === OrderStatus.PICKED_UP && !hasAssignedRider) {
      throw new ApiError(409, 'RIDER_NOT_ASSIGNED', 'Order must be assigned to a rider before pickup.');
    }
    return { idempotent: false };
  }

  if (to === OrderStatus.ACCEPTED || to === OrderStatus.READY) {
    if (actorRole !== Role.RESTAURANT || !isRestaurantOwner) {
      throw new ApiError(
        403,
        'FORBIDDEN_TRANSITION',
        `Only the owning restaurant or admin can move an order to ${to}.`
      );
    }
    return { idempotent: false };
  }

  if (to === OrderStatus.PICKED_UP || to === OrderStatus.DELIVERED) {
    if (actorRole !== Role.RIDER || !isAssignedRider) {
      throw new ApiError(
        403,
        'FORBIDDEN_TRANSITION',
        `Only the assigned rider or admin can move an order to ${to}.`
      );
    }
    return { idempotent: false };
  }

  if (to === OrderStatus.CANCELLED) {
    if (actorRole === Role.CUSTOMER) {
      if (!isCustomerOwner) {
        throw new ApiError(403, 'FORBIDDEN_TRANSITION', 'Customers can only cancel their own orders.');
      }
      if (from !== OrderStatus.PLACED && from !== OrderStatus.ACCEPTED) {
        throw new ApiError(
          409,
          'CANCELLATION_NOT_ALLOWED',
          `Customers cannot cancel an order once it is ${from}.`
        );
      }
      return { idempotent: false };
    }
    if (actorRole === Role.RESTAURANT) {
      if (!isRestaurantOwner) {
        throw new ApiError(403, 'FORBIDDEN_TRANSITION', 'Restaurants can only cancel their own orders.');
      }
      if (from === OrderStatus.PICKED_UP || from === OrderStatus.DELIVERED) {
        throw new ApiError(
          409,
          'CANCELLATION_NOT_ALLOWED',
          `Restaurants cannot cancel an order once it is ${from}.`
        );
      }
      return { idempotent: false };
    }
    throw new ApiError(403, 'FORBIDDEN_TRANSITION', 'Riders cannot cancel orders.');
  }

  return { idempotent: false };
}
