import { config } from '../config.ts';
import type { Coordinates, RiderRecord, SurgeCellSnapshot } from '../types.ts';

const EARTH_RADIUS_METERS = 6_371_000;

export function isValidCoordinates(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function haversineDistanceMeters(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDegrees(from: Coordinates, to: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;
  const dLng = toRad(to.lng - from.lng);
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function movePointToward(
  from: Coordinates,
  to: Coordinates,
  distanceMeters: number
): { point: Coordinates; reached: boolean; heading: number } {
  const total = haversineDistanceMeters(from, to);
  const heading = bearingDegrees(from, to);
  if (total <= distanceMeters || total < 1) {
    return { point: { lat: to.lat, lng: to.lng }, reached: true, heading };
  }
  const ratio = distanceMeters / total;
  return {
    point: {
      lat: from.lat + (to.lat - from.lat) * ratio,
      lng: from.lng + (to.lng - from.lng) * ratio,
    },
    reached: false,
    heading,
  };
}

export function getCellKey(coord: Coordinates, cellDeg: number = config.spatialCellDegrees): string {
  const latIdx = Math.floor(coord.lat / cellDeg);
  const lngIdx = Math.floor(coord.lng / cellDeg);
  return `${latIdx}:${lngIdx}`;
}

export function getCellCenter(cellKey: string, cellDeg: number = config.spatialCellDegrees): Coordinates {
  const [latStr, lngStr] = cellKey.split(':');
  const latIdx = Number.parseInt(latStr, 10);
  const lngIdx = Number.parseInt(lngStr, 10);
  return {
    lat: (latIdx + 0.5) * cellDeg,
    lng: (lngIdx + 0.5) * cellDeg,
  };
}

export function computeEtaSeconds(params: {
  riderLocation: Coordinates | null;
  pickupLocation: Coordinates;
  dropoffLocation: Coordinates;
  pickedUp: boolean;
  speedMps?: number;
  surgeMultiplier?: number;
  isBatched?: boolean;
}): { etaSeconds: number; distanceRemainingMeters: number } {
  const speed = Math.max(
    2.5,
    Math.min(18, params.speedMps && params.speedMps > 1 ? params.speedMps : config.defaultRiderSpeedMps)
  );
  const surgeFactor = Math.max(1, Math.min(2.2, params.surgeMultiplier ?? 1));
  const roadFactor = 1.28; // urban street network tortuosity factor

  if (params.pickedUp) {
    const start = params.riderLocation ?? params.pickupLocation;
    const straight = haversineDistanceMeters(start, params.dropoffLocation);
    const roadMeters = straight * roadFactor;
    const trafficSpeed = speed / Math.pow(surgeFactor, 0.35);
    const dropoffBuffer = 45; // parking + handoff
    return {
      etaSeconds: Math.max(30, Math.round(roadMeters / trafficSpeed + dropoffBuffer)),
      distanceRemainingMeters: Math.round(roadMeters),
    };
  }

  const legToPickup = params.riderLocation
    ? haversineDistanceMeters(params.riderLocation, params.pickupLocation)
    : 1200;
  const legToDropoff = haversineDistanceMeters(params.pickupLocation, params.dropoffLocation);
  const roadMeters = (legToPickup + legToDropoff) * roadFactor;
  const trafficSpeed = speed / Math.pow(surgeFactor, 0.35);
  const pickupBuffer = params.isBatched ? 180 : 90;
  const dropoffBuffer = 60;
  return {
    etaSeconds: Math.max(90, Math.round(roadMeters / trafficSpeed + pickupBuffer + dropoffBuffer)),
    distanceRemainingMeters: Math.round(roadMeters),
  };
}

/**
 * Spatial Grid Index (in-memory Redis GEO analog).
 * Provides O(1) location writes and O(local ring cells) radius queries.
 * Designed to easily handle 50k orders/day (hundreds of location pings/sec).
 */
export class SpatialLocationIndex {
  private readonly cellDeg: number;
  private readonly cells = new Map<string, Set<string>>();
  private readonly riderCell = new Map<string, string>();
  private readonly riderCoords = new Map<string, Coordinates>();

  constructor(cellDeg: number = config.spatialCellDegrees) {
    this.cellDeg = cellDeg;
  }

  public upsert(riderId: string, coord: Coordinates): string {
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
      targetSet = new Set<string>();
      this.cells.set(nextCell, targetSet);
    }
    targetSet.add(riderId);
    this.riderCell.set(riderId, nextCell);
    this.riderCoords.set(riderId, { lat: coord.lat, lng: coord.lng });
    return nextCell;
  }

  public remove(riderId: string): void {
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

  public clear(): void {
    this.cells.clear();
    this.riderCell.clear();
    this.riderCoords.clear();
  }

  public queryRadius(
    center: Coordinates,
    radiusMeters: number
  ): Array<{ riderId: string; distanceMeters: number; coords: Coordinates }> {
    const metersPerDegLat = 111_320;
    const cosLat = Math.max(0.1, Math.cos((center.lat * Math.PI) / 180));
    const metersPerDegLng = metersPerDegLat * cosLat;

    const dLatCells = Math.ceil(radiusMeters / (metersPerDegLat * this.cellDeg));
    const dLngCells = Math.ceil(radiusMeters / (metersPerDegLng * this.cellDeg));

    const centerLatIdx = Math.floor(center.lat / this.cellDeg);
    const centerLngIdx = Math.floor(center.lng / this.cellDeg);

    const results: Array<{ riderId: string; distanceMeters: number; coords: Coordinates }> = [];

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

  public getActiveCellCount(): number {
    return this.cells.size;
  }

  public getIndexedRiderCount(): number {
    return this.riderCoords.size;
  }

  public computeSurgeSnapshots(
    activeOrdersByCell: Map<string, number>,
    ridersMap: Map<string, RiderRecord>
  ): SurgeCellSnapshot[] {
    const keys = new Set<string>([...this.cells.keys(), ...activeOrdersByCell.keys()]);
    const snapshots: SurgeCellSnapshot[] = [];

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
      const ratio = availableRiders === 0 ? (activeOrders > 0 ? 3 : 0) : activeOrders / availableRiders;
      const surgeMultiplier =
        ratio <= 0.8 ? 1.0 : Math.min(2.5, Math.round((1 + (ratio - 0.8) * 0.65) * 100) / 100);

      snapshots.push({
        cellKey,
        center: getCellCenter(cellKey, this.cellDeg),
        activeOrders,
        availableRiders,
        surgeMultiplier,
      });
    }

    return snapshots.sort((a, b) => b.surgeMultiplier - a.surgeMultiplier || b.activeOrders - a.activeOrders);
  }
}
