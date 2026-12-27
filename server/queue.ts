import crypto from 'node:crypto';
import { config } from './config.ts';
import { realtime } from './realtime.ts';
import { store } from './store.ts';
import { DelayReason, type DispatchJob, DispatchStatus, OfferStatus, OrderStatus } from './types.ts';
import { haversineDistanceMeters } from './utils/geo.ts';

/**
 * Async Dispatch Worker driven by an in-memory priority queue.
 * - Never executes dispatch synchronously inside HTTP request handlers.
 * - Serializes worker ticks so parallel ready events and accept calls cannot race.
 * - Handles 30s offer timeouts by escalating to the next nearest available rider.
 * - Supports bonus features: 2-order route batching and surge-aware radius expansion.
 */
export class DispatchQueueWorker {
  private readonly queue: DispatchJob[] = [];
  private readonly queuedOrders = new Set<string>();
  private readonly excludedByOrder = new Map<string, Set<string>>();
  private processing = false;
  private scheduledImmediate = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  public totalJobsProcessed = 0;

  public start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.onSweepTick();
    }, config.dispatchSweepIntervalMs);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public reset(): void {
    this.queue.length = 0;
    this.queuedOrders.clear();
    this.excludedByOrder.clear();
    this.totalJobsProcessed = 0;
  }

  public enqueueOrder(orderId: string, opts?: { excludeRiderId?: string; delayMs?: number }): void {
    const order = store.orders.get(orderId);
    if (!order || order.status !== OrderStatus.READY || order.assignedRiderId !== null) {
      return;
    }

    if (opts?.excludeRiderId) {
      let excluded = this.excludedByOrder.get(orderId);
      if (!excluded) {
        excluded = new Set<string>();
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
    const surgeBonusRadius = Math.round((order.surgeMultiplier - 1) * 2_000);
    const radiusMeters = Math.min(
      config.dispatchMaxRadiusMeters,
      config.dispatchBaseRadiusMeters + (attempt - 1) * config.dispatchRadiusStepMeters + surgeBonusRadius
    );

    const job: DispatchJob = {
      id: `job_${crypto.randomBytes(5).toString('hex')}`,
      orderId,
      enqueuedAt: now,
      notBefore: now + (opts?.delayMs ?? 0),
      attempt,
      radiusMeters,
      excludedRiderIds: [...(this.excludedByOrder.get(orderId) ?? [])],
      // Higher surge / longer wait -> lower priority number (dispatched first)
      priority: Math.max(0, 100 - Math.round(order.surgeMultiplier * 20) - attempt * 5),
    };

    this.queue.push(job);
    this.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
    this.queuedOrders.add(orderId);
    this.scheduleProcess();
  }

  public wakeForAvailableRider(): void {
    let reEnqueued = false;
    for (const order of store.orders.values()) {
      if (
        order.status === OrderStatus.READY &&
        order.assignedRiderId === null &&
        order.currentOfferId === null &&
        (order.dispatchStatus === DispatchStatus.WAITING_FOR_RIDER ||
          order.dispatchStatus === DispatchStatus.SEARCHING)
      ) {
        // Clear exclusions once no riders were available so riders coming back online can serve it
        if (order.dispatchStatus === DispatchStatus.WAITING_FOR_RIDER) {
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

  public getStats() {
    return {
      queue_depth: this.queue.length,
      processing: this.processing,
      jobs_processed: this.totalJobsProcessed,
    };
  }

  private scheduleProcess(): void {
    if (this.scheduledImmediate) return;
    this.scheduledImmediate = true;
    setImmediate(() => {
      this.scheduledImmediate = false;
      void this.drainQueue();
    });
  }

  private onSweepTick(): void {
    const now = Date.now();
    store.sweepOfflineRiders(now);
    store.sweepExpiredOffers(now);
    // Retry any ready orders waiting for a rider every sweep
    for (const order of store.orders.values()) {
      if (
        order.status === OrderStatus.READY &&
        order.assignedRiderId === null &&
        order.currentOfferId === null &&
        !this.queuedOrders.has(order.id)
      ) {
        this.enqueueOrder(order.id);
      }
    }
    if (this.queue.length > 0) {
      this.scheduleProcess();
    }
  }

  private async drainQueue(): Promise<void> {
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

  private processSingleJob(job: DispatchJob): void {
    const order = store.orders.get(job.orderId);
    if (!order || order.status !== OrderStatus.READY || order.assignedRiderId !== null) {
      this.excludedByOrder.delete(job.orderId);
      return;
    }

    // If an active pending offer already exists, leave it alone until accepted/rejected/expired
    if (order.currentOfferId) {
      const existing = store.offers.get(order.currentOfferId);
      if (existing && existing.status === OfferStatus.PENDING && Date.now() < existing.expiresAt) {
        return;
      }
    }

    const excluded = this.excludedByOrder.get(job.orderId) ?? new Set<string>();
    const candidates = store.spatialIndex.queryRadius(order.pickupLocation, job.radiusMeters);

    // Refresh surge multiplier at dispatch time
    order.surgeMultiplier = store.getSurgeMultiplierForLocation(order.pickupLocation);

    let chosenRiderId: string | null = null;
    let chosenDistance = Infinity;
    let chosenIsBatched = false;
    let bestScore = Infinity;

    for (const candidate of candidates) {
      if (excluded.has(candidate.riderId)) continue;
      const rider = store.riders.get(candidate.riderId);
      if (!rider || !rider.online) continue;
      if (Boolean(rider.isDemo) !== Boolean(order.isDemo)) continue;
      if (rider.activeOrderIds.length >= rider.capacity) continue;

      // Skip riders already holding pending offers for all remaining slots
      const remainingSlots = rider.capacity - rider.activeOrderIds.length;
      const activePendingOffers = store.getOffersForRider(rider.id, false).length;
      if (activePendingOffers >= remainingSlots) continue;

      let isBatched = false;
      let score = candidate.distanceMeters;

      if (rider.activeOrderIds.length > 0) {
        if (!config.enableOrderBatching) continue;
        // Bonus: evaluate whether the new order fits along the rider's current active route
        const primaryOrder = store.orders.get(rider.activeOrderIds[0]);
        if (!primaryOrder) continue;
        const pickupDetour = haversineDistanceMeters(primaryOrder.pickupLocation, order.pickupLocation);
        const dropoffDetour = haversineDistanceMeters(primaryOrder.dropoffLocation, order.dropoffLocation);
        if (pickupDetour > config.batchMaxDetourMeters && dropoffDetour > config.batchMaxDetourMeters) {
          continue;
        }
        isBatched = true;
        // Slight preference for idle riders unless batched rider is significantly closer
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
      // Escalate radius before moving to WAITING_FOR_RIDER
      if (job.radiusMeters < config.dispatchMaxRadiusMeters) {
        this.enqueueOrder(job.orderId, { delayMs: 250 });
        return;
      }

      order.dispatchStatus = DispatchStatus.WAITING_FOR_RIDER;
      order.delayReason =
        order.expiredOfferCount >= 2 ? DelayReason.OFFER_TIMEOUT_CASCADE : DelayReason.NO_RIDER_AVAILABLE;
      order.delayNotes =
        order.expiredOfferCount >= 2
          ? `${order.expiredOfferCount} offers expired; waiting for next available rider.`
          : `No online riders with free capacity within ${Math.round(config.dispatchMaxRadiusMeters / 1000)}km.`;
      order.updatedAt = new Date().toISOString();
      store.publishOrderUpdate(order, 'dispatch');
      realtime.publishOpsEvent('queue_updated', this.getStats());
      return;
    }

    const offer = store.createOfferAtomic({
      orderId: order.id,
      riderId: chosenRiderId,
      distanceMeters: chosenDistance,
      isBatched: chosenIsBatched,
    });

    if (!offer) {
      this.enqueueOrder(job.orderId, { delayMs: 200 });
      return;
    }

    realtime.publishOpsEvent('queue_updated', this.getStats());
  }
}

export const dispatchWorker = new DispatchQueueWorker();

// Wire store callbacks to async queue
store.setListeners({
  onOrderReady: (orderId: string) => {
    dispatchWorker.enqueueOrder(orderId);
  },
  onRiderBecameAvailable: () => {
    dispatchWorker.wakeForAvailableRider();
  },
  onOfferExpired: (orderId: string, riderId: string) => {
    dispatchWorker.enqueueOrder(orderId, { excludeRiderId: riderId });
  },
});
