import { useEffect, useState, type ReactNode } from 'react';
import { Send } from 'lucide-react';
import type { DelayClassificationView, OrderView, SupportAskResponse } from '../types.ts';

interface SupportPanelProps {
  orders: OrderView[];
  selectedOrderId: string | null;
}

function formatEta(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds <= 0) return 'Arrived';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs.toString().padStart(2, '0')}s` : `${secs}s`;
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={idx} className="font-mono text-xs text-slate-900 bg-slate-100 px-1 py-0.5 rounded">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function FormattedAnswer({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-slate-800">
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={i} className="h-1" />;
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          return (
            <div key={i} className="flex gap-2 pl-2">
              <span className="text-slate-400 select-none">•</span>
              <span>{renderInlineMarkdown(trimmed.slice(2))}</span>
            </div>
          );
        }
        return <p key={i}>{renderInlineMarkdown(trimmed)}</p>;
      })}
    </div>
  );
}

function statusTone(status: string | null): string {
  switch (status) {
    case 'DELIVERED':
      return 'text-emerald-700';
    case 'PICKED_UP':
      return 'text-sky-700';
    case 'READY':
      return 'text-red-700';
    case 'PLACED':
      return 'text-amber-700';
    case 'CANCELLED':
      return 'text-slate-500';
    default:
      return 'text-slate-900';
  }
}

export function SupportPanel({ orders, selectedOrderId }: SupportPanelProps) {
  const [orderId, setOrderId] = useState(selectedOrderId || orders[0]?.id || '');
  const [question, setQuestion] = useState('Where is my order and is it delayed?');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<SupportAskResponse | null>(null);

  const [delays, setDelays] = useState<{
    classifications: DelayClassificationView[];
    summary_by_reason: Record<string, number>;
  } | null>(null);
  const [classifying, setClassifying] = useState(false);

  // Keep order selection synchronized when the user switches orders or resets the scene
  useEffect(() => {
    if (orders.length === 0) {
      setOrderId('');
      return;
    }
    const currentExists = orders.some((o) => o.id === orderId);
    if (!currentExists) {
      setOrderId(selectedOrderId && orders.some((o) => o.id === selectedOrderId) ? selectedOrderId : orders[0].id);
      setResponse(null);
      setError(null);
    }
  }, [orders, orderId, selectedOrderId]);

  useEffect(() => {
    if (selectedOrderId && orders.some((o) => o.id === selectedOrderId)) {
      setOrderId(selectedOrderId);
    }
  }, [selectedOrderId, orders]);

  const effectiveOrderId = orders.some((o) => o.id === orderId) ? orderId : orders[0]?.id || '';

  async function handleAsk(customQuestion?: string) {
    const q = (customQuestion ?? question).trim();
    if (!q) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/ops/support/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: effectiveOrderId || undefined,
          question: q,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message || 'Unable to query AI support.');
        setResponse(null);
      } else {
        setResponse(data as SupportAskResponse);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setLoading(false);
    }
  }

  async function handleClassifyAll() {
    setClassifying(true);
    try {
      const res = await fetch('/api/ops/delays/run', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setDelays(data);
      }
    } finally {
      setClassifying(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Grounded Order Support</h2>
            <p className="text-sm text-slate-600 mt-1">
              Queries <span className="font-mono text-xs text-slate-800">POST /api/support/ask</span> through live tool calls so order status, ETA, and delay reasons are never invented.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block">
              <span className="text-xs font-medium text-slate-700">Order</span>
              <select
                value={effectiveOrderId}
                onChange={(e) => {
                  setOrderId(e.target.value);
                  setError(null);
                }}
                className="mt-1.5 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-slate-900 focus:outline-none"
              >
                {orders.length === 0 && <option value="">No orders yet</option>}
                {orders.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.id} · {o.status}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-col justify-end">
              <span className="text-xs font-medium text-slate-700 mb-1.5">Quick Prompts</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const q = 'Where is my order right now?';
                    setQuestion(q);
                    void handleAsk(q);
                  }}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Where is it?
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const q = 'Why is this order delayed and what should ops do?';
                    setQuestion(q);
                    void handleAsk(q);
                  }}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Why is it late?
                </button>
              </div>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAsk();
            }}
            className="flex flex-col sm:flex-row gap-3"
          >
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about an order status, ETA, or delay reason..."
              className="flex-1 rounded-md border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0"
            >
              <Send className="w-4 h-4" />
              {loading ? 'Checking...' : 'Ask Support'}
            </button>
          </form>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              {error}
            </div>
          )}

          {response && (
            <div className="space-y-4 pt-4 border-t border-slate-200">
              {/* Structured authoritative status summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pb-3 border-b border-slate-100 text-xs">
                <div>
                  <div className="text-slate-500">Order Status</div>
                  <div className={`mt-0.5 font-mono font-semibold ${statusTone(response.status ?? response.order_status)}`}>
                    {response.status ?? response.order_status ?? 'Unknown'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Payment</div>
                  <div className="mt-0.5 font-mono text-slate-900">
                    {response.payment_status ?? '—'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">ETA</div>
                  <div className="mt-0.5 font-mono text-slate-900 tabular-nums">
                    {formatEta(response.eta_seconds)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Delay Reason</div>
                  <div className="mt-0.5 font-mono text-slate-900 truncate">
                    {response.delay_classification?.delay_reason ?? '—'}
                  </div>
                </div>
              </div>

              <div>
                <div className="text-xs text-slate-500 mb-2">
                  Grounded via {response.tool_calls.length} tool call{response.tool_calls.length === 1 ? '' : 's'}
                  {response.order_id ? ` · ${response.order_id}` : ''}
                </div>
                <FormattedAnswer text={response.answer} />
              </div>

              {response.tool_calls.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold text-slate-700 mb-2">
                    Tool Call Trace ({response.tool_calls.length})
                  </h3>
                  <div className="space-y-2">
                    {response.tool_calls.map((tc, i) => (
                      <details
                        key={`${tc.name}-${i}`}
                        className="border border-slate-200 rounded-md bg-slate-50 px-3 py-2 text-xs"
                      >
                        <summary className="cursor-pointer font-mono font-medium text-slate-800">
                          {tc.name}({JSON.stringify(tc.arguments)})
                        </summary>
                        <pre className="mt-2 overflow-x-auto text-[11px] leading-relaxed text-slate-700 font-mono">
                          {JSON.stringify(tc.result, null, 2)}
                        </pre>
                      </details>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Delay Classification</h2>
              <p className="text-sm text-slate-600 mt-1">
                Ops triage across all orders by root cause.
              </p>
            </div>
            <button
              type="button"
              onClick={handleClassifyAll}
              disabled={classifying}
              className="px-3.5 py-2 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {classifying ? 'Running...' : 'Classify All'}
            </button>
          </div>

          {!delays ? (
            <p className="text-sm text-slate-500 pt-4 border-t border-slate-100">
              Run classification to inspect payment pending orders, prep delays, offer timeout cascades, and silent riders.
            </p>
          ) : (
            <div className="space-y-4 pt-3 border-t border-slate-200">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono text-slate-700 tabular-nums">
                {Object.entries(delays.summary_by_reason).map(([reason, count]) => (
                  <span key={reason}>
                    {reason}: <strong className="text-slate-900">{count}</strong>
                  </span>
                ))}
              </div>
              <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
                {delays.classifications.map((c) => (
                  <div key={c.order_id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2 font-mono">
                      <span className="font-medium text-slate-900">{c.order_id}</span>
                      <span
                        className={
                          c.severity === 'high'
                            ? 'text-red-700 font-semibold'
                            : c.severity === 'medium'
                              ? 'text-amber-700 font-medium'
                              : 'text-slate-600'
                        }
                      >
                        {c.delay_reason}
                      </span>
                    </div>
                    <p className="text-slate-600 mt-1">{c.explanation}</p>
                    <p className="text-slate-500 mt-0.5">Action: {c.recommended_action}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
