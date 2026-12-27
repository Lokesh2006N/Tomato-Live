import { GoogleGenAI } from '@google/genai';
import { config } from './config.ts';
import { store } from './store.ts';
import { ApiError, type AuthClaims, type DelayClassification, Role } from './types.ts';

let geminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY || config.geminiApiKey;
  if (!apiKey) {
    throw new ApiError(
      503,
      'AI_NOT_CONFIGURED',
      'GEMINI_API_KEY is not configured on the server. Set it in Settings > Secrets to enable AI support.'
    );
  }
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return geminiClient;
}

const SUPPORT_TOOLS = [
  {
    type: 'function' as const,
    name: 'list_my_orders',
    description:
      'List recent orders the authenticated caller is allowed to view (customer, restaurant, rider, or admin). Call this first when the user asks about their order without giving an order_id.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Maximum number of recent orders to return (1-10, default 5).',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'get_order_status',
    description:
      'Fetch the authoritative current status, payment status, total, items, dispatch status, and coordinates of an order.',
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'string',
          description: 'The Tomato order ID, e.g. ord_1a2b3c4d5e6f.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_rider_and_eta',
    description:
      'Fetch the assigned rider details, live location coordinates, online status, last ping age, active load, distance remaining, and live ETA in seconds.',
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'string',
          description: 'The Tomato order ID.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_order_timeline_and_delays',
    description:
      'Fetch the complete state transition history, expired/rejected offer counts, dispatch attempts, surge multiplier, and exact timestamps for an order.',
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'string',
          description: 'The Tomato order ID.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'classify_delay_reason',
    description:
      'Classify why an order is delayed (or confirm it is ON_TIME) based on authoritative timestamps, offer timeouts, payment status, rider heartbeat, and zone surge.',
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'string',
          description: 'The Tomato order ID.',
        },
      },
      required: ['order_id'],
    },
  },
];

function authorizeOrderAccess(
  orderId: string,
  auth: AuthClaims
): { ok: true; order: NonNullable<ReturnType<typeof store.orders.get>> } | { ok: false; error: string } {
  const order = store.orders.get(orderId);
  if (!order) {
    return { ok: false, error: `Order '${orderId}' was not found in the system.` };
  }
  const allowed =
    auth.role === Role.ADMIN ||
    (auth.role === Role.CUSTOMER && order.customerId === auth.sub) ||
    (auth.role === Role.RESTAURANT && order.restaurantId === auth.sub) ||
    (auth.role === Role.RIDER && order.assignedRiderId === auth.sub);

  if (!allowed) {
    return { ok: false, error: `You do not have permission to view order '${orderId}'.` };
  }
  return { ok: true, order };
}

function executeSupportTool(
  toolName: string,
  rawArgs: unknown,
  auth: AuthClaims,
  defaultOrderId?: string
): Record<string, unknown> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;

  if (toolName === 'list_my_orders') {
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 5;
    const limit = Math.max(1, Math.min(10, rawLimit));
    const orders = [...store.orders.values()]
      .filter((o) => {
        if (auth.role === Role.ADMIN) return true;
        if (auth.role === Role.CUSTOMER) return o.customerId === auth.sub;
        if (auth.role === Role.RESTAURANT) return o.restaurantId === auth.sub;
        if (auth.role === Role.RIDER) return o.assignedRiderId === auth.sub;
        return false;
      })
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit)
      .map((o) => ({
        id: o.id,
        status: o.status,
        payment_status: o.paymentStatus,
        dispatch_status: o.dispatchStatus,
        total: o.total,
        assigned_rider_id: o.assignedRiderId,
        eta_seconds: o.etaSeconds,
        delay_reason: o.delayReason,
        updated_at: o.updatedAt,
      }));
    return { orders, count: orders.length };
  }

  const orderId =
    typeof args.order_id === 'string' && args.order_id.trim().length > 0
      ? args.order_id.trim()
      : defaultOrderId?.trim() || '';

  if (!orderId) {
    return { error: 'Missing order_id. Call list_my_orders to look up the caller’s recent orders, or ask for an order ID.' };
  }

  const check = authorizeOrderAccess(orderId, auth);
  if (!check.ok) {
    return { error: check.error };
  }
  const order = check.order;

  if (toolName === 'get_order_status') {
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
      updated_at: order.updatedAt,
    };
  }

  if (toolName === 'get_rider_and_eta') {
    const rider = order.assignedRiderId ? store.riders.get(order.assignedRiderId) : null;
    return {
      order_id: order.id,
      status: order.status,
      assigned: rider !== null,
      rider: rider
        ? {
            id: rider.id,
            name: rider.name,
            online: rider.online,
            location: rider.location,
            speed_mps: rider.speedMps,
            active_load: rider.activeOrderIds.length,
            capacity: rider.capacity,
            seconds_since_last_ping: rider.lastPingAt ? Math.round((Date.now() - rider.lastPingAt) / 1000) : null,
          }
        : null,
      eta_seconds: order.etaSeconds,
      distance_remaining_meters: order.distanceRemainingMeters,
    };
  }

  if (toolName === 'get_order_timeline_and_delays') {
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
        cancelled_at: order.cancelledAt,
      },
      history: order.history,
    };
  }

  if (toolName === 'classify_delay_reason') {
    return store.classifyDelay(order.id) as unknown as Record<string, unknown>;
  }

  return { error: `Unknown tool: ${toolName}` };
}

export interface SupportAskResult {
  answer: string;
  order_id: string | null;
  order_status: string | null;
  status: string | null;
  payment_status: string | null;
  dispatch_status: string | null;
  eta_seconds: number | null;
  delay_classification: DelayClassification | null;
  tool_calls: Array<{ name: string; arguments: Record<string, unknown>; result: Record<string, unknown> }>;
  grounded: boolean;
}

export async function askSupportWithTools(params: {
  question: string;
  orderId?: string;
  auth: AuthClaims;
}): Promise<SupportAskResult> {
  const ai = getGeminiClient();

  let resolvedOrderId: string | undefined;
  let delayClassification: DelayClassification | null = null;
  let orderStatus: string | null = null;

  if (params.orderId) {
    const check = authorizeOrderAccess(params.orderId, params.auth);
    if (!check.ok) {
      throw new ApiError(
        check.error.includes('not found') ? 404 : 403,
        check.error.includes('not found') ? 'ORDER_NOT_FOUND' : 'FORBIDDEN',
        check.error
      );
    }
    resolvedOrderId = check.order.id;
    orderStatus = check.order.status;
    delayClassification = store.classifyDelay(check.order.id);
  }

  const systemInstruction = [
    'You are Tomato Live Order Support.',
    'STRICT GROUNDING RULE: Always call the provided tools before stating ANY order status, rider detail, ETA, payment status, or delay reason.',
    'If no order_id is provided, call list_my_orders first to find the caller’s most recent order, then call get_order_status, get_rider_and_eta, and classify_delay_reason for it.',
    'Never invent, guess, or extrapolate a status, rider name, ETA, or delay reason not explicitly returned by a tool call.',
    'If the tool reports an error or empty order list, clearly tell the user what the tool returned.',
    'Write concise, plain-language sentences without excessive markdown formatting. Always quote the exact order status (PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, or CANCELLED), ETA if available, and the exact delay_reason classification when delayed.',
  ].join(' ');

  const userPrompt = resolvedOrderId
    ? `Order ID: ${resolvedOrderId}\nCustomer/Ops Question: ${params.question}`
    : params.question;

  const toolCallsTrace: SupportAskResult['tool_calls'] = [];

  try {
    const conversationSteps: Array<Record<string, unknown>> = [
      { type: 'user_input', content: [{ type: 'text', text: userPrompt }] },
    ];

    let currentInteraction = await ai.interactions.create({
      model: 'gemini-helium',
      input: userPrompt,
      system_instruction: systemInstruction,
      tools: SUPPORT_TOOLS,
      generation_config: { thinking_level: 'low' },
      store: false,
    });

    // Multi-turn tool execution loop (max 4 rounds)
    let rounds = 0;
    while (rounds < 4) {
      const stepList = (currentInteraction.steps ?? []) as Array<Record<string, unknown>>;
      const pendingCalls = stepList.filter((s) => s.type === 'function_call');
      if (pendingCalls.length === 0) break;

      const resultSteps: Array<{
        type: 'function_result';
        call_id: string;
        name: string;
        result: string;
      }> = [];

      for (const call of pendingCalls) {
        const callName = String(call.name ?? '');
        const callId = String(call.id ?? '');
        const callArgs =
          call.arguments && typeof call.arguments === 'object'
            ? (call.arguments as Record<string, unknown>)
            : {};

        const toolOutput = executeSupportTool(callName, callArgs, params.auth, resolvedOrderId);
        toolCallsTrace.push({
          name: callName,
          arguments: callArgs,
          result: toolOutput,
        });

        if (callName === 'classify_delay_reason' && typeof toolOutput.delay_reason === 'string') {
          delayClassification = toolOutput as unknown as DelayClassification;
        }
        if (typeof toolOutput.status === 'string') {
          orderStatus = toolOutput.status;
        }
        if (!resolvedOrderId && typeof callArgs.order_id === 'string' && callArgs.order_id.trim()) {
          resolvedOrderId = callArgs.order_id.trim();
        }
        if (
          !resolvedOrderId &&
          callName === 'list_my_orders' &&
          Array.isArray(toolOutput.orders) &&
          toolOutput.orders.length > 0
        ) {
          const first = toolOutput.orders[0] as Record<string, unknown>;
          if (typeof first.id === 'string') {
            resolvedOrderId = first.id;
          }
        }

        resultSteps.push({
          type: 'function_result',
          call_id: callId,
          name: callName,
          result: JSON.stringify(toolOutput),
        });
      }

      conversationSteps.push(...stepList, ...resultSteps);

      currentInteraction = await ai.interactions.create({
        model: 'gemini-helium',
        input: conversationSteps as unknown as Parameters<typeof ai.interactions.create>[0]['input'],
        system_instruction: systemInstruction,
        tools: SUPPORT_TOOLS,
        generation_config: { thinking_level: 'low' },
        store: false,
      });

      rounds += 1;
    }

    const finalOrder = resolvedOrderId ? store.orders.get(resolvedOrderId) : undefined;
    if (finalOrder && authorizeOrderAccess(finalOrder.id, params.auth).ok) {
      orderStatus = finalOrder.status;
      if (!delayClassification) {
        delayClassification = store.classifyDelay(finalOrder.id);
      }
    }

    const answer = currentInteraction.output_text?.trim() || 'No grounded response was generated for this request.';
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
      grounded: toolCallsTrace.length > 0,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Upstream Gemini API error';
    throw new ApiError(502, 'AI_UPSTREAM_ERROR', `AI support service error: ${message}`);
  }
}

export async function classifyOrderDelaysForOps(orderIds?: string[]): Promise<{
  classifications: DelayClassification[];
  summary_by_reason: Record<string, number>;
}> {
  const targets = orderIds && orderIds.length > 0
    ? orderIds
    : [...store.orders.values()].map((o) => o.id);

  const classifications: DelayClassification[] = [];
  const summary: Record<string, number> = {};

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
    summary_by_reason: summary,
  };
}
