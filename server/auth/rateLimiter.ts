import { Request, Response, NextFunction } from 'express';
import { telemetryService } from '../monitoring/telemetryService';

interface RateLimitRecord {
  timestamps: number[];
}

const rateBuckets = new Map<string, RateLimitRecord>();

// Clean up stale buckets every 5 minutes to prevent memory leaks
setInterval(() => {
  const cutoff = Date.now() - 300000;
  for (const [key, record] of rateBuckets.entries()) {
    record.timestamps = record.timestamps.filter((t) => t > cutoff);
    if (record.timestamps.length === 0) {
      rateBuckets.delete(key);
    }
  }
}, 300000).unref();

export function resetRateLimiterBucketsForTesting(): void {
  if (process.env.NODE_ENV === 'test') {
    rateBuckets.clear();
  }
}

/**
 * In-memory sliding window rate limiter middleware.
 * Scope: State is held in memory per running Node.js instance (for multi-instance
 * horizontal production scaling across Cloud Run / Render replicas, replace or back
 * `rateBuckets` with a shared Redis store).
 * Supports per-authenticated-user scoping (`user-or-ip`) to prevent legitimate
 * concurrent users behind shared mobile carrier NAT IPs from blocking each other.
 */
export function createRateLimiter(options: {
  windowMs?: number;
  maxRequests?: number;
  keyPrefix?: string;
  keyStrategy?: 'user-or-ip' | 'ip';
  enforceInTest?: boolean;
}) {
  const windowMs = options.windowMs || 60000;
  const maxRequests = options.maxRequests || 60;
  const keyPrefix = options.keyPrefix || 'rl';
  const keyStrategy = options.keyStrategy || 'user-or-ip';
  const enforceInTest = options.enforceInTest === true;

  return (req: Request, res: Response, next: NextFunction): void => {
    // Bypass in test mode unless explicitly testing rate-limiting
    if (process.env.NODE_ENV === 'test' && !enforceInTest) {
      return next();
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const identifier =
      keyStrategy === 'user-or-ip' && req.user?.uid
        ? `uid:${req.user.uid}`
        : `ip:${clientIp}`;
    const bucketKey = `${keyPrefix}:${identifier}`;
    const now = Date.now();
    const windowStart = now - windowMs;

    let record = rateBuckets.get(bucketKey);
    if (!record) {
      record = { timestamps: [] };
      rateBuckets.set(bucketKey, record);
    }

    // Filter to requests within current window
    record.timestamps = record.timestamps.filter((t) => t > windowStart);

    if (record.timestamps.length >= maxRequests) {
      const oldest = record.timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      telemetryService.recordRateLimit(req.originalUrl || req.path || '/', keyPrefix);
      res.setHeader('Retry-After', retryAfterSec);
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: `Too many requests. Please try again in ${retryAfterSec} seconds.`,
        },
      });
      return;
    }

    record.timestamps.push(now);
    next();
  };
}
