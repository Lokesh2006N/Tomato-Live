import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.ts';
import { ApiError, type AuthClaims, Role } from './types.ts';

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signJwt(payload: { sub: string; role: Role; name: string }, expiresInSec = config.jwtExpiresInSeconds): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      sub: payload.sub,
      role: payload.role,
      name: payload.name,
      iat: nowSec,
      exp: nowSec + expiresInSec,
    } satisfies AuthClaims)
  );
  const data = `${header}.${body}`;
  const signature = crypto
    .createHmac('sha256', config.jwtSecret)
    .update(data)
    .digest();
  return `${data}.${base64UrlEncode(signature)}`;
}

export function verifyJwt(token: string): AuthClaims {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new ApiError(401, 'INVALID_TOKEN', 'Malformed JWT token.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', config.jwtSecret).update(data).digest()
  );

  const actualBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ApiError(401, 'INVALID_TOKEN', 'Invalid JWT signature.');
  }

  let claims: AuthClaims;
  try {
    claims = JSON.parse(base64UrlDecode(payloadB64)) as AuthClaims;
  } catch {
    throw new ApiError(401, 'INVALID_TOKEN', 'Invalid JWT payload.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!claims.sub || !claims.role || typeof claims.exp !== 'number' || claims.exp < nowSec) {
    throw new ApiError(401, 'TOKEN_EXPIRED', 'JWT token has expired.');
  }
  if (!Object.values(Role).includes(claims.role)) {
    throw new ApiError(401, 'INVALID_TOKEN', 'Invalid role claim in JWT.');
  }
  return claims;
}

export interface AuthedRequest extends Request {
  auth?: AuthClaims;
  rawBody?: Buffer;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}

export function requireAuth(req: AuthedRequest, _res: Response, next: NextFunction): void {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Missing Authorization Bearer token.');
    }
    req.auth = verifyJwt(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function optionalAuth(req: AuthedRequest, _res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (token) {
    try {
      req.auth = verifyJwt(token);
    } catch {
      // Ignore invalid token on optional routes
    }
  }
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new ApiError(401, 'UNAUTHORIZED', 'Authentication required.'));
      return;
    }
    if (!roles.includes(req.auth.role)) {
      next(
        new ApiError(
          403,
          'FORBIDDEN',
          `Role '${req.auth.role}' is not allowed to access this resource. Required: ${roles.join(', ')}.`
        )
      );
      return;
    }
    next();
  };
}

/**
 * Computes the HMAC-SHA256 webhook signature header matching:
 * X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function signWebhookPayload(rawBody: string | Buffer, timestampSec: number, secret = config.webhookSecret): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const sig = crypto.createHmac('sha256', secret).update(`${timestampSec}.${bodyStr}`).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret = config.webhookSecret,
  toleranceSeconds = config.webhookToleranceSeconds
): { timestampSec: number; signatureHex: string } {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    throw new ApiError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header.');
  }

  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const idx = segment.indexOf('=');
    if (idx === -1) continue;
    const key = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    parts.set(key, val);
  }

  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  if (!tRaw || !v1) {
    throw new ApiError(401, 'INVALID_SIGNATURE_FORMAT', 'X-Signature must contain t=<unix_seconds>,v1=<hex>.');
  }

  const timestampSec = Number.parseInt(tRaw, 10);
  if (!Number.isFinite(timestampSec) || String(timestampSec) !== tRaw) {
    throw new ApiError(401, 'INVALID_SIGNATURE_TIMESTAMP', 'Signature timestamp must be a valid unix integer.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > toleranceSeconds) {
    throw new ApiError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      `Webhook signature timestamp outside allowed tolerance window (±${toleranceSeconds}s).`
    );
  }

  const signedPayload = `${timestampSec}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const actualBuf = Buffer.from(v1.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed.');
  }

  return { timestampSec, signatureHex: v1.toLowerCase() };
}
