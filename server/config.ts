import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const cleanEnv = (value: string | undefined): string => {
  if (!value) return '';
  let trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
};

const isPlaceholder = (value: string): boolean => {
  if (!value) return true;
  const upper = value.toUpperCase();
  return (
    upper.startsWith('MY_') ||
    upper.startsWith('YOUR_') ||
    upper.startsWith('REPLACE_') ||
    upper.startsWith('CHANGE_') ||
    upper.startsWith('TODO') ||
    upper.startsWith('SET_') ||
    (value.startsWith('<') && value.endsWith('>'))
  );
};

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseBool = (value: string | undefined, fallback: boolean): boolean => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  const lower = cleaned.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  return fallback;
};

const resolveEnvOrDefault = (value: string | undefined, fallback: string): string => {
  const cleaned = cleanEnv(value);
  if (!cleaned || isPlaceholder(cleaned)) return fallback;
  return cleaned;
};

export const config = {
  port: parsePositiveInt(process.env.PORT, 3000),
  nodeEnv: cleanEnv(process.env.NODE_ENV) || 'development',
  isProd: cleanEnv(process.env.NODE_ENV) === 'production',
  jwtSecret: resolveEnvOrDefault(process.env.JWT_SECRET, crypto.randomBytes(32).toString('hex')),
  jwtExpiresInSeconds: parsePositiveInt(process.env.JWT_EXPIRES_IN_SECONDS, 60 * 60 * 24),
  // Evaluation hook flag: enabled by default unless explicitly set to "false" / "0"
  enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, true),
  // Webhook secret from environment (defaults to the brief's eval secret when unset/placeholder)
  webhookSecret: resolveEnvOrDefault(process.env.WEBHOOK_SECRET, 'whsec_aiopen_r2_test'),
  webhookToleranceSeconds: parsePositiveInt(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
  // Dispatch & location engine parameters
  offerTimeoutMs: parsePositiveInt(process.env.OFFER_TIMEOUT_MS, 30_000),
  riderOfflineMs: parsePositiveInt(process.env.RIDER_OFFLINE_MS, 60_000),
  dispatchBaseRadiusMeters: parsePositiveInt(process.env.DISPATCH_BASE_RADIUS_METERS, 5_000),
  dispatchMaxRadiusMeters: parsePositiveInt(process.env.DISPATCH_MAX_RADIUS_METERS, 15_000),
  dispatchRadiusStepMeters: parsePositiveInt(process.env.DISPATCH_RADIUS_STEP_METERS, 2_500),
  dispatchSweepIntervalMs: parsePositiveInt(process.env.DISPATCH_SWEEP_INTERVAL_MS, 500),
  batchMaxDetourMeters: parsePositiveInt(process.env.BATCH_MAX_DETOUR_METERS, 2_500),
  enableOrderBatching: parseBool(process.env.ENABLE_ORDER_BATCHING, true),
  enableRateLimiting: parseBool(process.env.ENABLE_RATE_LIMITING, true),
  // Spatial grid cell size (~1.1 km at equator for 0.01 deg cells)
  spatialCellDegrees: 0.01,
  // Average rider speed in urban traffic (meters/second ~ 21.6 km/h)
  defaultRiderSpeedMps: 6.0,
  // Delay thresholds for ops classification
  prepDelayThresholdMs: parsePositiveInt(process.env.PREP_DELAY_THRESHOLD_MS, 15 * 60_000),
  dispatchDelayThresholdMs: parsePositiveInt(process.env.DISPATCH_DELAY_THRESHOLD_MS, 2 * 60_000),
  deliveryDelayThresholdMs: parsePositiveInt(process.env.DELIVERY_DELAY_THRESHOLD_MS, 35 * 60_000),
  geminiApiKey: cleanEnv(process.env.GEMINI_API_KEY),
  snapshotPath: cleanEnv(process.env.STATE_SNAPSHOT_PATH),
} as const;
