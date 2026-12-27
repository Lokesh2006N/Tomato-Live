import { useEffect, useMemo, useState } from 'react';
import { Play, Plus, RefreshCw, Search, Square } from 'lucide-react';
import { CityMap } from './components/CityMap.tsx';
import { SupportPanel } from './components/SupportPanel.tsx';
import type { OpsOverview, OrderView } from './types.ts';

type TabKey = 'map' | 'orders' | 'dispatch' | 'support';

function formatEta(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds <= 0) return 'Arrived';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs.toString().padStart(2, '0')}s` : `${secs}s`;
}

function formatDistance(meters: number | null): string {
  if (meters === null) return '—';
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

function statusTextClass(status: string): string {
  switch (status) {
    case 'DELIVERED':
      return 'text-emerald-700';
    case 'PICKED_UP':
      return 'text-sky-700';
    case 'READY':
      return 'text-red-700';
    case 'ACCEPTED':
      return 'text-slate-900';
    case 'PLACED':
      return 'text-amber-700';
    case 'CANCELLED':
      return 'text-slate-500';
    default:
      return 'text-slate-700';
  }
}

export default function App() {
  const [tab, setTab] = useState<TabKey>('map');
  const [overview, setOverview] = useState<OpsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const fetchOverview = async () => {
    try {
      const res = await fetch('/api/ops/overview');
      if (!res.ok) throw new Error('Failed to load operational overview.');
      const data = (await res.json()) as OpsOverview;
      setOverview(data);
      setSelectedOrderId((prev) => prev ?? data.orders[0]?.id ?? null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to reach backend.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchOverview();

    // Real-time SSE updates from backend gateway
    const es = new EventSource('/api/ops/stream');
    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer !== null) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void fetchOverview();
      }, 250);
    };

    es.addEventListener('snapshot', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as OpsOverview;
        setOverview(data);
        setSelectedOrderId((prev) => prev ?? data.orders[0]?.id ?? null);
        setLoading(false);
      } catch {
        // ignore parse error
      }
    });
    es.addEventListener('order_updated', scheduleRefresh);
    es.addEventListener('rider_updated', scheduleRefresh);
    es.addEventListener('offer_updated', scheduleRefresh);
    es.addEventListener('queue_updated', scheduleRefresh);
    es.addEventListener('simulator_status', scheduleRefresh);

    const poll = window.setInterval(() => {
      void fetchOverview();
    }, 3000);

    return () => {
      es.close();
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      window.clearInterval(poll);
    };
  }, []);

  const selectedOrder: OrderView | null = useMemo(() => {
    if (!overview) return null;
    if (selectedOrderId) {
      const hit = overview.orders.find((o) => o.id === selectedOrderId);
      if (hit) return hit;
    }
    return overview.orders[0] ?? null;
  }, [overview, selectedOrderId]);

  const filteredOrders = useMemo(() => {
    if (!overview) return [];
    const q = searchQuery.trim().toLowerCase();
    return overview.orders.filter((o) => {
      if (statusFilter !== 'ALL' && o.status !== statusFilter) return false;
      if (!q) return true;
      return (
        o.id.toLowerCase().includes(q) ||
        o.status.toLowerCase().includes(q) ||
        (o.rider_id ?? '').toLowerCase().includes(q) ||
        (o.delay_reason ?? '').toLowerCase().includes(q)
      );
    });
  }, [overview, statusFilter, searchQuery]);

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusyAction(key);
    setActionError(null);
    try {
      await fn();
      await fetchOverview();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusyAction(null);
    }
  }

  const handleToggleSimulator = () =>
    runAction('sim', async () => {
      const endpoint = overview?.simulator.running ? '/api/ops/simulator/stop' : '/api/ops/simulator/start';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 32, orders: 45 }),
      });
      if (!res.ok) throw new Error('Failed to toggle simulation.');
    });

  const handleCreateOrder = () =>
    runAction('create', async () => {
      const res = await fetch('/api/ops/orders/create', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to create order.');
      setSelectedOrderId(data.id);
    });

  const handlePayOrder = (orderId: string) =>
    runAction(`pay-${orderId}`, async () => {
      const res = await fetch(`/api/ops/orders/${orderId}/pay`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Webhook payment failed.');
    });

  const handleMarkReady = (orderId: string) =>
    runAction(`ready-${orderId}`, async () => {
      const res = await fetch(`/api/ops/orders/${orderId}/ready`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || 'Failed to mark order ready.');
    });

  const handleReset = () =>
    runAction('reset', async () => {
      const res = await fetch('/api/ops/reset', { method: 'POST' });
      if (!res.ok) throw new Error('Failed to reset state.');
      setSelectedOrderId(null);
    });

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Three-zone Top Bar Contract */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200">
        <div className="max-w-[1360px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              setTab('map');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Tomato Live
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => setTab('map')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                tab === 'map' ? 'text-slate-900 underline underline-offset-8 decoration-red-600 decoration-2' : 'hover:text-slate-900'
              }`}
            >
              Live Map
            </button>
            <button
              type="button"
              onClick={() => setTab('orders')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                tab === 'orders' ? 'text-slate-900 underline underline-offset-8 decoration-red-600 decoration-2' : 'hover:text-slate-900'
              }`}
            >
              Orders
            </button>
            <button
              type="button"
              onClick={() => setTab('dispatch')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                tab === 'dispatch' ? 'text-slate-900 underline underline-offset-8 decoration-red-600 decoration-2' : 'hover:text-slate-900'
              }`}
            >
              Dispatch
            </button>
            <button
              type="button"
              onClick={() => setTab('support')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                tab === 'support' ? 'text-slate-900 underline underline-offset-8 decoration-red-600 decoration-2' : 'hover:text-slate-900'
              }`}
            >
              AI Support
            </button>
            <a
              href="/docs"
              target="_blank"
              rel="noreferrer"
              className="whitespace-nowrap shrink-0 hover:text-slate-900 transition-colors"
            >
              API Docs
            </a>
          </nav>

          <button
            type="button"
            onClick={handleToggleSimulator}
            disabled={busyAction === 'sim'}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              overview?.simulator.running
                ? 'bg-slate-900 hover:bg-slate-800 text-white'
                : 'bg-red-600 hover:bg-red-700 text-white'
            }`}
          >
            {overview?.simulator.running ? (
              <>
                <Square className="w-3.5 h-3.5" />
                Stop Simulation
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" />
                Start Simulation
              </>
            )}
          </button>
        </div>

        {/* Mobile navigation row */}
        <div className="md:hidden flex items-center gap-4 px-4 pb-2.5 overflow-x-auto text-xs font-medium text-slate-600 border-t border-slate-100 pt-2">
          {(['map', 'orders', 'dispatch', 'support'] as TabKey[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`whitespace-nowrap shrink-0 ${tab === key ? 'text-red-700 font-semibold' : ''}`}
            >
              {key === 'map' ? 'Live Map' : key === 'orders' ? 'Orders' : key === 'dispatch' ? 'Dispatch' : 'AI Support'}
            </button>
          ))}
          <a href="/docs" target="_blank" rel="noreferrer" className="whitespace-nowrap shrink-0">
            API Docs
          </a>
        </div>
      </header>

      <main className="max-w-[1360px] mx-auto px-6 py-6 space-y-6">
        {/* Summary KPI Strip */}
        {overview && (
          <section className="grid grid-cols-2 lg:grid-cols-5 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs text-slate-500">Orders</div>
              <div className="mt-1 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
                {overview.metrics.total_orders}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                {overview.metrics.status_counts.READY ?? 0} ready · {overview.metrics.status_counts.DELIVERED ?? 0} delivered
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Online Riders</div>
              <div className="mt-1 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
                {overview.metrics.online_riders}
                <span className="text-sm font-normal text-slate-400">/{overview.metrics.total_riders}</span>
              </div>
              <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                {overview.metrics.active_riders} carrying · {overview.metrics.spatial_cells} grid cells
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Dispatch Queue</div>
              <div className="mt-1 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
                {overview.metrics.queue.queue_depth}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                {overview.metrics.pending_offers} pending offers · {overview.metrics.batched_assignments} batched
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Location Writes</div>
              <div className="mt-1 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
                {overview.metrics.location_writes}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                {overview.metrics.dispatches_assigned} assignments completed
              </div>
            </div>

            <div className="p-4 col-span-2 lg:col-span-1">
              <div className="text-xs text-slate-500">Safety Invariants</div>
              <div
                className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
                  overview.metrics.invariants.ok ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {overview.metrics.invariants.ok ? 'Verified' : 'Violation'}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                0 double-assign · {overview.metrics.late_accepts_blocked} late blocked
              </div>
            </div>
          </section>
        )}

        {actionError && (
          <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {actionError}
          </div>
        )}

        {loading || !overview ? (
          <div className="bg-white border border-slate-200 rounded-lg p-12 text-center text-sm text-slate-500">
            Loading live dispatch state...
          </div>
        ) : (
          <>
            {tab === 'map' && (
              <div className="space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <h1 className="text-lg font-semibold text-slate-900">Live Dispatch Operations</h1>
                    <p className="text-sm text-slate-600">
                      Real-time spatial grid synced over Server-Sent Events from the async dispatch worker.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCreateOrder}
                      disabled={busyAction === 'create'}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-white border border-slate-300 hover:bg-slate-50 text-xs font-medium text-slate-900 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Create Order
                    </button>
                    <button
                      type="button"
                      onClick={handleReset}
                      disabled={busyAction === 'reset'}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-white border border-slate-300 hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors whitespace-nowrap shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Reset Scene
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  <div className="lg:col-span-8">
                    <CityMap
                      restaurants={overview.restaurants}
                      riders={overview.riders}
                      orders={overview.orders}
                      offers={overview.pending_offers}
                      surgeCells={overview.surge_cells}
                      selectedOrderId={selectedOrder?.id ?? null}
                      onSelectOrder={(id) => setSelectedOrderId(id)}
                    />
                  </div>

                  {/* Order Inspector */}
                  <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
                    <div className="p-4">
                      <div className="text-xs text-slate-500">Selected Order</div>
                      {selectedOrder ? (
                        <>
                          <div className="mt-1 flex items-center justify-between gap-2">
                            <span className="font-mono text-sm font-semibold text-slate-900">
                              {selectedOrder.id}
                            </span>
                            <span className={`font-mono text-xs font-semibold ${statusTextClass(selectedOrder.status)}`}>
                              {selectedOrder.status}
                            </span>
                          </div>
                          <div className="mt-2 text-xs text-slate-600 tabular-nums">
                            Total ${selectedOrder.total.toFixed(2)} · Payment {selectedOrder.payment_status} · Surge {selectedOrder.surge_multiplier.toFixed(2)}x
                          </div>
                        </>
                      ) : (
                        <div className="mt-2 text-sm text-slate-500">No order selected.</div>
                      )}
                    </div>

                    {selectedOrder && (
                      <>
                        <div className="p-4 grid grid-cols-2 gap-4 text-xs">
                          <div>
                            <div className="text-slate-500">ETA</div>
                            <div className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                              {formatEta(selectedOrder.eta_seconds)}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">Distance</div>
                            <div className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                              {formatDistance(selectedOrder.distance_remaining_meters)}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">Rider</div>
                            <div className="mt-0.5 font-mono text-slate-900 truncate">
                              {selectedOrder.rider_id ?? 'Unassigned'}
                            </div>
                          </div>
                          <div>
                            <div className="text-slate-500">Dispatch</div>
                            <div className="mt-0.5 font-mono text-slate-900">
                              {selectedOrder.dispatch_status}
                            </div>
                          </div>
                        </div>

                        <div className="p-4 space-y-2">
                          <div className="text-xs text-slate-500">Lifecycle Actions</div>
                          <div className="flex flex-wrap gap-2">
                            {selectedOrder.payment_status !== 'SUCCEEDED' && selectedOrder.status === 'PLACED' && (
                              <button
                                type="button"
                                onClick={() => handlePayOrder(selectedOrder.id)}
                                disabled={busyAction === `pay-${selectedOrder.id}`}
                                className="px-3 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0"
                              >
                                Send Signed Payment Webhook
                              </button>
                            )}
                            {selectedOrder.status === 'ACCEPTED' && (
                              <button
                                type="button"
                                onClick={() => handleMarkReady(selectedOrder.id)}
                                disabled={busyAction === `ready-${selectedOrder.id}`}
                                className="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0"
                              >
                                Mark Ready (Enqueue Dispatch)
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setTab('support')}
                              className="px-3 py-1.5 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-medium transition-colors whitespace-nowrap shrink-0"
                            >
                              Ask AI Support
                            </button>
                          </div>
                          {selectedOrder.delay_reason && (
                            <p className="text-xs text-slate-600 pt-1">
                              Reason: <span className="font-mono text-slate-800">{selectedOrder.delay_reason}</span>
                              {selectedOrder.delay_notes ? ` — ${selectedOrder.delay_notes}` : ''}
                            </p>
                          )}
                        </div>

                        <div className="p-4">
                          <div className="text-xs text-slate-500 mb-2">Recent Transitions</div>
                          <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs font-mono">
                            {selectedOrder.history.map((h, i) => (
                              <div key={i} className="flex items-center justify-between gap-2 text-slate-700">
                                <span>
                                  {h.from ? `${h.from} → ` : ''}
                                  <strong className="text-slate-900">{h.to}</strong>
                                </span>
                                <span className="text-slate-400 tabular-nums">
                                  {new Date(h.at).toLocaleTimeString()}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </>
                    )}
                  </aside>
                </div>
              </div>
            )}

            {tab === 'orders' && (
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto">
                    {['ALL', 'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'].map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setStatusFilter(s)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                          statusFilter === s
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                  </div>

                  <div className="relative w-full sm:w-64">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter order or rider ID"
                      className="w-full pl-8 pr-3 py-1.5 rounded-md border border-slate-300 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-600 font-medium">
                        <th className="py-2.5 px-4">Order ID</th>
                        <th className="py-2.5 px-4">Status</th>
                        <th className="py-2.5 px-4">Payment</th>
                        <th className="py-2.5 px-4">Dispatch</th>
                        <th className="py-2.5 px-4">Rider</th>
                        <th className="py-2.5 px-4 text-right">Total</th>
                        <th className="py-2.5 px-4 text-right">ETA</th>
                        <th className="py-2.5 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {filteredOrders.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-10 text-center text-slate-500">
                            No orders match the current filter.
                          </td>
                        </tr>
                      ) : (
                        filteredOrders.map((order) => (
                          <tr
                            key={order.id}
                            onClick={() => setSelectedOrderId(order.id)}
                            className={`hover:bg-slate-50 cursor-pointer ${
                              order.id === selectedOrder?.id ? 'bg-slate-50' : ''
                            }`}
                          >
                            <td className="py-2.5 px-4 font-mono font-medium text-slate-900">{order.id}</td>
                            <td className={`py-2.5 px-4 font-mono font-semibold ${statusTextClass(order.status)}`}>
                              {order.status}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-slate-700">{order.payment_status}</td>
                            <td className="py-2.5 px-4 font-mono text-slate-700">
                              {order.dispatch_status}
                              {order.batched_with_order_id ? ' (batched)' : ''}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-slate-700">{order.rider_id ?? '—'}</td>
                            <td className="py-2.5 px-4 font-mono text-right text-slate-900">
                              ${order.total.toFixed(2)}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-right text-slate-700">
                              {formatEta(order.eta_seconds)}
                            </td>
                            <td
                              className="py-2.5 px-4 text-right"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {order.payment_status !== 'SUCCEEDED' && order.status === 'PLACED' ? (
                                <button
                                  type="button"
                                  onClick={() => handlePayOrder(order.id)}
                                  className="text-emerald-700 hover:underline font-medium whitespace-nowrap"
                                >
                                  Pay webhook
                                </button>
                              ) : order.status === 'ACCEPTED' ? (
                                <button
                                  type="button"
                                  onClick={() => handleMarkReady(order.id)}
                                  className="text-red-700 hover:underline font-medium whitespace-nowrap"
                                >
                                  Mark ready
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedOrderId(order.id);
                                    setTab('map');
                                  }}
                                  className="text-slate-600 hover:underline font-medium whitespace-nowrap"
                                >
                                  Track
                                </button>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {tab === 'dispatch' && (
              <div className="space-y-6">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-slate-900">Pending Offers (30s Window)</h2>
                      <span className="text-xs font-mono text-slate-500 tabular-nums">
                        {overview.pending_offers.length} active
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-slate-600 font-medium">
                            <th className="py-2 px-4">Offer</th>
                            <th className="py-2 px-4">Order</th>
                            <th className="py-2 px-4">Rider</th>
                            <th className="py-2 px-4 text-right">Distance</th>
                            <th className="py-2 px-4 text-right">Expires In</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                          {overview.pending_offers.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="py-8 text-center font-sans text-slate-500">
                                No pending dispatch offers right now.
                              </td>
                            </tr>
                          ) : (
                            overview.pending_offers.map((offer) => (
                              <tr key={offer.offer_id}>
                                <td className="py-2 px-4 text-slate-900">{offer.offer_id}</td>
                                <td className="py-2 px-4 text-slate-700">{offer.order_id}</td>
                                <td className="py-2 px-4 text-slate-700">
                                  {offer.rider_id}
                                  {offer.is_batched ? ' (batch)' : ''}
                                </td>
                                <td className="py-2 px-4 text-right text-slate-700">
                                  {offer.distance_meters} m
                                </td>
                                <td className="py-2 px-4 text-right text-amber-700 font-semibold">
                                  {offer.seconds_remaining}s
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                    <h2 className="text-sm font-semibold text-slate-900">Concurrency & Idempotency Counters</h2>
                    <div className="grid grid-cols-2 gap-y-3 gap-x-6 text-xs">
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Double assignments</span>
                        <span className="font-mono font-semibold text-emerald-700 tabular-nums">
                          {overview.metrics.invariants.doubleAssignments.length}
                        </span>
                      </div>
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Capacity violations</span>
                        <span className="font-mono font-semibold text-emerald-700 tabular-nums">
                          {overview.metrics.invariants.capacityViolations.length}
                        </span>
                      </div>
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Race accepts blocked</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.double_assignment_blocked}
                        </span>
                      </div>
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Late accepts blocked</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.late_accepts_blocked}
                        </span>
                      </div>
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Duplicate webhooks</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.duplicate_webhooks_blocked}
                        </span>
                      </div>
                      <div className="flex justify-between border-b border-slate-100 pb-2">
                        <span className="text-slate-600">Idempotent order replays</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.idempotent_order_replays}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-600">Expired offers escalated</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.expired_offers}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-600">Batched route assignments</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {overview.metrics.batched_assignments}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-slate-900">Rider Fleet & Capacity</h2>
                    <span className="text-xs font-mono text-slate-500 tabular-nums">
                      Offline threshold: 60s silent
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-slate-600 font-medium">
                          <th className="py-2 px-4">Rider</th>
                          <th className="py-2 px-4">State</th>
                          <th className="py-2 px-4">Load / Cap</th>
                          <th className="py-2 px-4">Grid Cell</th>
                          <th className="py-2 px-4 text-right">Last Ping</th>
                          <th className="py-2 px-4 text-right">Total Pings</th>
                          <th className="py-2 px-4 text-right">Completed</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                        {overview.riders.slice(0, 50).map((r) => (
                          <tr key={r.id}>
                            <td className="py-2 px-4 text-slate-900">{r.id}</td>
                            <td className={`py-2 px-4 font-semibold ${r.online ? 'text-emerald-700' : 'text-slate-400'}`}>
                              {r.online ? 'ONLINE' : 'OFFLINE'}
                            </td>
                            <td className="py-2 px-4 text-slate-800">
                              {r.active_load} / {r.capacity}
                            </td>
                            <td className="py-2 px-4 text-slate-600">{r.cell_key ?? '—'}</td>
                            <td className="py-2 px-4 text-right text-slate-600">
                              {r.seconds_since_ping !== null ? `${r.seconds_since_ping}s ago` : '—'}
                            </td>
                            <td className="py-2 px-4 text-right text-slate-700">{r.total_pings}</td>
                            <td className="py-2 px-4 text-right text-slate-900">{r.completed_deliveries}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {tab === 'support' && (
              <SupportPanel orders={overview.orders} selectedOrderId={selectedOrder?.id ?? null} />
            )}
          </>
        )}
      </main>
    </div>
  );
}
