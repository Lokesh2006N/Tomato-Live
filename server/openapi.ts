export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency order dispatch, spatial rider location tracking, signed payment webhooks, real-time SSE streaming, and Gemini-powered order support API.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object' },
            },
            required: ['code', 'message'],
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number' },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
          dispatch_status: { type: 'string' },
          rider_id: { type: 'string', nullable: true },
          eta_seconds: { type: 'number', nullable: true },
          distance_remaining_meters: { type: 'number', nullable: true },
          surge_multiplier: { type: 'number' },
          delay_reason: { type: 'string', nullable: true },
          pickup_location: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
          },
          dropoff_location: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
          },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service health check',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user account and receive a JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  email: { type: 'string' },
                  password: { type: 'string' },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  capacity: { type: 'integer' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                },
                required: ['email', 'password', 'name', 'role'],
              },
            },
          },
        },
        responses: { '201': { description: 'Created user and JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT token',
        responses: { '200': { description: 'JWT token and user profile' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', default: 3 },
                  restaurants: { type: 'integer', default: 1 },
                  customers: { type: 'integer', default: 1 },
                  rider_capacity: { type: 'integer', default: 2 },
                  near: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                    required: ['lat', 'lng'],
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Provisioned actors with signed JWT tokens' },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order idempotently using Idempotency-Key header',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  restaurant_id: { type: 'string' },
                  customer_id: { type: 'string' },
                  total: { type: 'number' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        unit_price: { type: 'number' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  pickup_location: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                  dropoff_location: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                },
                required: ['restaurant_id'],
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created' },
          '200': { description: 'Idempotent replay returning existing order' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
      get: {
        summary: 'List orders scoped to authenticated role',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Order list' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details including id, status, total, rider location, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order JSON' }, '404': { description: 'Not found' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Advance order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
                required: ['status'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Transition succeeded' },
          '409': { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Real-time Server-Sent Events (SSE) tracking stream with rider location, status, and live ETA',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'text/event-stream SSE feed' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest high-frequency rider GPS location ping (O(1) spatial grid update)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed_mps: { type: 'number' },
                },
                required: ['lat', 'lng'],
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested and ETA recomputed' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Returns { offers: [{ offer_id, order_id, ... }] }',
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer (guards against races, capacity overflow, and late timeout)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and rider assigned atomically' },
          '409': { description: 'OFFER_EXPIRED, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY' },
        },
      },
    },
    '/api/riders/nearby': {
      get: {
        summary: 'Find nearby online riders within radius using spatial grid index',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'radius_meters', in: 'query', schema: { type: 'number', default: 5000 } },
        ],
        responses: { '200': { description: 'Nearby riders ordered by distance' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Receive signed payment webhook (HMAC-SHA256 over "<t>.<raw body>")',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735280000,v1=<hex>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                    required: ['order_id', 'amount'],
                  },
                },
                required: ['id', 'type', 'data'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Verified and processed idempotently' },
          '401': { description: 'Forged, missing, or expired signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support powered by Gemini function calling',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string' },
                },
                required: ['question'],
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer with tool call trace and delay classification' } },
      },
    },
    '/api/ops/delays/classify': {
      post: {
        summary: 'Classify delay reasons for ops across orders',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay classifications and counts by reason' } },
      },
    },
  },
};

export function renderDocsHtml(): string {
  const escaped = JSON.stringify(openApiSpec, null, 2)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tomato Live — OpenAPI Docs</title>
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
      <div class="sub">OpenAPI 3.1 Specification · Order Dispatch & Live Tracking Backend</div>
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
          '<div class="meta">' + sec + ' · Responses: ' + resCodes + '</div>';
        container.appendChild(div);
      }
    }
  </script>
</body>
</html>`;
}
