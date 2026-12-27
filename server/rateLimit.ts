import type { NextFunction, Request, Response } from 'express';
import { config } from './config.ts';
import { ApiError } from './types.ts';

interface WindowEntry {
  timestamps: number[];
}

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  const buckets = new Map<string, WindowEntry>();
  let lastPrune = Date.now();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.enableRateLimiting) {
      next();
      return;
    }

    const now = Date.now();
    // Periodic pruning to keep memory bounded
    if (now - lastPrune > options.windowMs * 2) {
      for (const [k, entry] of buckets.entries()) {
        if (entry.timestamps.length === 0 || now - entry.timestamps[entry.timestamps.length - 1] > options.windowMs) {
          buckets.delete(k);
        }
      }
      lastPrune = now;
    }

    const authSub = (req as Request & { auth?: { sub?: string } }).auth?.sub;
    const authHeader = req.headers.authorization;
    const tokenKey = authHeader && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim().slice(-24)
      : undefined;
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${authSub ?? tokenKey ?? ip}`;

    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      buckets.set(key, entry);
    }

    const cutoff = now - options.windowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }

    const remaining = Math.max(0, options.maxRequests - entry.timestamps.length);
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining - 1)));

    if (entry.timestamps.length >= options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.timestamps[0] + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      next(
        new ApiError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Too many requests. Try again in ${retryAfterSec} seconds.`
        )
      );
      return;
    }

    entry.timestamps.push(now);
    next();
  };
}
