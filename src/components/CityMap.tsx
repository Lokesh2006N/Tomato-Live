import { useMemo } from 'react';
import type { OfferView, OrderView, RestaurantView, RiderView, SurgeCellView } from '../types.ts';

interface CityMapProps {
  restaurants: RestaurantView[];
  riders: RiderView[];
  orders: OrderView[];
  offers: OfferView[];
  surgeCells: SurgeCellView[];
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
}

const WIDTH = 820;
const HEIGHT = 460;
const PADDING = 40;

export function CityMap({
  restaurants,
  riders,
  orders,
  offers,
  surgeCells,
  selectedOrderId,
  onSelectOrder,
}: CityMapProps) {
  const bounds = useMemo(() => {
    const lats: number[] = [];
    const lngs: number[] = [];

    for (const r of restaurants) {
      lats.push(r.location.lat);
      lngs.push(r.location.lng);
    }
    for (const r of riders) {
      if (r.location) {
        lats.push(r.location.lat);
        lngs.push(r.location.lng);
      }
    }
    for (const o of orders) {
      if (o.status === 'DELIVERED' || o.status === 'CANCELLED') continue;
      lats.push(o.pickup_location.lat, o.dropoff_location.lat);
      lngs.push(o.pickup_location.lng, o.dropoff_location.lng);
    }

    if (lats.length === 0) {
      return { minLat: 12.95, maxLat: 12.995, minLng: 77.57, maxLng: 77.62 };
    }

    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);
    const latPad = Math.max(0.004, (maxLat - minLat) * 0.14);
    const lngPad = Math.max(0.004, (maxLng - minLng) * 0.14);

    return {
      minLat: minLat - latPad,
      maxLat: maxLat + latPad,
      minLng: minLng - lngPad,
      maxLng: maxLng + lngPad,
    };
  }, [restaurants, riders, orders]);

  const project = (lat: number, lng: number) => {
    const xRatio = (lng - bounds.minLng) / Math.max(0.0001, bounds.maxLng - bounds.minLng);
    const yRatio = (lat - bounds.minLat) / Math.max(0.0001, bounds.maxLat - bounds.minLat);
    return {
      x: PADDING + xRatio * (WIDTH - PADDING * 2),
      y: HEIGHT - PADDING - yRatio * (HEIGHT - PADDING * 2),
    };
  };

  const activeOrders = useMemo(
    () => orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'),
    [orders]
  );

  const riderById = useMemo(() => {
    const map = new Map<string, RiderView>();
    for (const r of riders) map.set(r.id, r);
    return map;
  }, [riders]);

  const orderById = useMemo(() => {
    const map = new Map<string, OrderView>();
    for (const o of orders) map.set(o.id, o);
    return map;
  }, [orders]);

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3 border-b border-slate-200">
        <div className="text-sm font-semibold text-slate-900">Spatial Dispatch Grid</div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm bg-slate-900" />
            Restaurant
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-full bg-emerald-600" />
            Idle rider
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-full bg-red-600" />
            Active rider
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-full border-2 border-sky-600 bg-white" />
            Dropoff
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-0.5 bg-amber-500" />
            Pending offer
          </span>
        </div>
      </div>

      <div className="relative bg-slate-50">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="w-full h-auto block"
          role="img"
          aria-label="Live city dispatch map showing restaurants, moving riders, offers, and delivery routes"
        >
          {/* Subtle coordinate grid */}
          {Array.from({ length: 10 }).map((_, i) => {
            const x = PADDING + (i / 9) * (WIDTH - PADDING * 2);
            return (
              <line
                key={`vg-${i}`}
                x1={x}
                y1={PADDING}
                x2={x}
                y2={HEIGHT - PADDING}
                stroke="#e2e8f0"
                strokeWidth="1"
              />
            );
          })}
          {Array.from({ length: 6 }).map((_, i) => {
            const y = PADDING + (i / 5) * (HEIGHT - PADDING * 2);
            return (
              <line
                key={`hg-${i}`}
                x1={PADDING}
                y1={y}
                x2={WIDTH - PADDING}
                y2={y}
                stroke="#e2e8f0"
                strokeWidth="1"
              />
            );
          })}

          {/* Surge demand cells */}
          {surgeCells
            .filter((c) => c.surgeMultiplier > 1.05)
            .map((cell) => {
              const p = project(cell.center.lat, cell.center.lng);
              return (
                <circle
                  key={cell.cellKey}
                  cx={p.x}
                  cy={p.y}
                  r={Math.min(54, 22 + cell.surgeMultiplier * 14)}
                  fill="rgba(220, 38, 38, 0.08)"
                  stroke="rgba(220, 38, 38, 0.25)"
                  strokeDasharray="4 3"
                  strokeWidth="1"
                />
              );
            })}

          {/* Active delivery routes (pickup -> dropoff & rider -> target) */}
          {activeOrders.map((order) => {
            const isSelected = order.id === selectedOrderId;
            const pickup = project(order.pickup_location.lat, order.pickup_location.lng);
            const dropoff = project(order.dropoff_location.lat, order.dropoff_location.lng);
            const rider = order.rider_id ? riderById.get(order.rider_id) : null;
            const riderPos = rider?.location ? project(rider.location.lat, rider.location.lng) : null;

            return (
              <g
                key={`route-${order.id}`}
                onClick={() => onSelectOrder(order.id)}
                className="cursor-pointer"
              >
                <line
                  x1={pickup.x}
                  y1={pickup.y}
                  x2={dropoff.x}
                  y2={dropoff.y}
                  stroke={isSelected ? '#dc2626' : '#cbd5e1'}
                  strokeWidth={isSelected ? 2.5 : 1.25}
                  strokeDasharray={order.status === 'PICKED_UP' ? undefined : '4 4'}
                />
                {riderPos && (
                  <line
                    x1={riderPos.x}
                    y1={riderPos.y}
                    x2={order.status === 'PICKED_UP' ? dropoff.x : pickup.x}
                    y2={order.status === 'PICKED_UP' ? dropoff.y : pickup.y}
                    stroke={isSelected ? '#b91c1c' : '#dc2626'}
                    strokeOpacity={isSelected ? 0.95 : 0.55}
                    strokeWidth={isSelected ? 2.5 : 1.5}
                  />
                )}
                <circle
                  cx={dropoff.x}
                  cy={dropoff.y}
                  r={isSelected ? 6 : 4}
                  fill="#ffffff"
                  stroke={isSelected ? '#dc2626' : '#0284c7'}
                  strokeWidth={isSelected ? 2.5 : 1.75}
                />
              </g>
            );
          })}

          {/* Pending dispatch offers */}
          {offers.map((offer) => {
            const rider = riderById.get(offer.rider_id);
            const order = orderById.get(offer.order_id);
            if (!rider?.location || !order) return null;
            const rp = project(rider.location.lat, rider.location.lng);
            const pp = project(order.pickup_location.lat, order.pickup_location.lng);
            return (
              <line
                key={offer.offer_id}
                x1={rp.x}
                y1={rp.y}
                x2={pp.x}
                y2={pp.y}
                stroke="#d97706"
                strokeWidth="1.5"
                strokeDasharray="3 3"
              />
            );
          })}

          {/* Restaurants */}
          {restaurants.map((rest) => {
            const p = project(rest.location.lat, rest.location.lng);
            return (
              <g key={rest.id}>
                <rect
                  x={p.x - 5}
                  y={p.y - 5}
                  width={10}
                  height={10}
                  rx={2}
                  fill="#0f172a"
                />
                <text
                  x={p.x + 8}
                  y={p.y + 3}
                  fontSize="10"
                  fill="#334155"
                  className="font-sans select-none"
                >
                  {rest.name.slice(0, 18)}
                </text>
              </g>
            );
          })}

          {/* Riders */}
          {riders.map((rider) => {
            if (!rider.location) return null;
            const p = project(rider.location.lat, rider.location.lng);
            const isBusy = rider.active_load > 0;
            const fill = !rider.online ? '#94a3b8' : isBusy ? '#dc2626' : '#16a34a';
            const linkedOrder = rider.active_order_ids[0];
            return (
              <g
                key={rider.id}
                onClick={() => {
                  if (linkedOrder) onSelectOrder(linkedOrder);
                }}
                className={linkedOrder ? 'cursor-pointer' : undefined}
              >
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isBusy ? 5.5 : 4.2}
                  fill={fill}
                  stroke="#ffffff"
                  strokeWidth="1.5"
                />
                {rider.active_load > 1 && (
                  <text
                    x={p.x}
                    y={p.y + 3}
                    textAnchor="middle"
                    fontSize="7"
                    fill="#ffffff"
                    className="font-mono font-semibold"
                  >
                    {rider.active_load}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-t border-slate-200 bg-white text-xs font-mono text-slate-500 tabular-nums">
          <span>
            Bounds {bounds.minLat.toFixed(4)}..{bounds.maxLat.toFixed(4)} N · {bounds.minLng.toFixed(4)}..{bounds.maxLng.toFixed(4)} E
          </span>
          <span>
            {activeOrders.length} active routes · {riders.filter((r) => r.online).length}/{riders.length} riders online
          </span>
        </div>
      </div>
    </div>
  );
}
