import { recordApplicationError } from '../admin/systemHealthService';

export type AuthFailureReason =
  | 'MISSING_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'INVALID_TOKEN'
  | 'AUTH_SERVICE_UNAVAILABLE'
  | 'ACCOUNT_SUSPENDED'
  | 'FORBIDDEN';

export interface EndpointMetricSummary {
  endpoint: string;
  count: number;
  errorCount: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  lastSeenAt: string;
}

export interface TelemetrySnapshot {
  startedAt: string;
  totalRequests: number;
  inFlightRequests: number;
  errors4xx: number;
  errors5xx: number;
  rateLimitedCount: number;
  timeoutCount: number;
  authFailures: {
    total: number;
    byReason: Record<AuthFailureReason, number>;
    recent: Array<{
      timestamp: string;
      reason: AuthFailureReason;
      endpoint: string;
    }>;
  };
  overallLatencyMs: {
    avg: number;
    p95: number;
    max: number;
    sampleCount: number;
  };
  endpoints: EndpointMetricSummary[];
  recentLogs: Array<{
    timestamp: string;
    level: 'info' | 'warn' | 'error';
    event: string;
    details?: Record<string, any>;
  }>;
}

const SENSITIVE_KEY_PATTERN =
  /^(authorization|cookie|set-cookie|password|passwd|secret|token|idtoken|refreshtoken|clientsecret|webhooksecret|ipnsecret|apikey|api_key|private_key|privatekey|signedurl|viewtoken|kycdocument|documentdata|filedata|base64|contentbase64|identitynumber|documentnumber|idnumber|nationalid|passportnumber|taxid|bankaccountnumber|payoutaccount|routingnumber|iban|cvv|cardnumber|pan)$/i;

const SENSITIVE_SUBSTRING_PATTERN =
  /(password|secret|private[_-]?key|id[_-]?token|refresh[_-]?token|bearer|document[_-]?number|identity[_-]?number|passport|national[_-]?id|base64)/i;

const MAX_STRING_LEN = 240;
const MAX_ENDPOINT_KEYS = 60;
const LATENCY_WINDOW = 100;

export function scrubString(input: string): string {
  let cleaned = String(input);
  // Redact Bearer tokens and JWTs
  cleaned = cleaned.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  cleaned = cleaned.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
  // Redact Google/Firebase API keys & PEM keys
  cleaned = cleaned.replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED_KEY]');
  cleaned = cleaned.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  // Redact data URIs / long base64 payloads (e.g., KYC document images/PDFs)
  cleaned = cleaned.replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{16,}/gi, '[REDACTED_DATA_URI]');
  if (cleaned.length > MAX_STRING_LEN) {
    cleaned = `${cleaned.slice(0, MAX_STRING_LEN)}…[truncated]`;
  }
  return cleaned;
}

export function sanitizeTelemetryData(value: unknown, depth: number = 0): any {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[TRUNCATED_DEPTH]';

  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
      code: (value as any).code,
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeTelemetryData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 30);
    for (const [k, v] of entries) {
      if (SENSITIVE_KEY_PATTERN.test(k) || SENSITIVE_SUBSTRING_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeTelemetryData(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Normalizes dynamic path segments (Firestore IDs, order IDs, payment intents, UIDs)
 * so telemetry endpoint metrics stay bounded in cardinality.
 */
export function normalizeEndpointPath(method: string, rawPath: string): string {
  const pathOnly = String(rawPath || '/').split('?')[0] || '/';
  const normalizedSegments = pathOnly.split('/').map((seg) => {
    if (!seg) return seg;
    if (/^(ORD-|pi_|evt_|doc_|pay_|seller_|prod_|req_|dispute_|sub_)[A-Za-z0-9_-]+$/i.test(seg)) {
      return ':id';
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) {
      return ':id';
    }
    if (/^[A-Za-z0-9_-]{18,}$/.test(seg) && !['seller_applications', 'admin_notifications'].includes(seg)) {
      return ':id';
    }
    if (/^\d+$/.test(seg)) {
      return ':num';
    }
    return seg;
  });
  return `${method.toUpperCase()} ${normalizedSegments.join('/')}`;
}

function computePercentile(sortedAsc: number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

interface InternalEndpointBucket {
  count: number;
  errorCount: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
  samples: number[];
  lastSeenAt: string;
}

class TelemetryStore {
  private startedAt = new Date().toISOString();
  private totalRequests = 0;
  private inFlightRequests = 0;
  private errors4xx = 0;
  private errors5xx = 0;
  private rateLimitedCount = 0;
  private timeoutCount = 0;
  private overallSamples: number[] = [];
  private endpointBuckets = new Map<string, InternalEndpointBucket>();
  private authFailureCounts: Record<AuthFailureReason, number> = {
    MISSING_TOKEN: 0,
    TOKEN_EXPIRED: 0,
    TOKEN_REVOKED: 0,
    INVALID_TOKEN: 0,
    AUTH_SERVICE_UNAVAILABLE: 0,
    ACCOUNT_SUSPENDED: 0,
    FORBIDDEN: 0,
  };
  private recentAuthFailures: Array<{ timestamp: string; reason: AuthFailureReason; endpoint: string }> = [];
  private recentLogs: Array<{
    timestamp: string;
    level: 'info' | 'warn' | 'error';
    event: string;
    details?: Record<string, any>;
  }> = [];

  reset() {
    this.startedAt = new Date().toISOString();
    this.totalRequests = 0;
    this.inFlightRequests = 0;
    this.errors4xx = 0;
    this.errors5xx = 0;
    this.rateLimitedCount = 0;
    this.timeoutCount = 0;
    this.overallSamples = [];
    this.endpointBuckets.clear();
    this.authFailureCounts = {
      MISSING_TOKEN: 0,
      TOKEN_EXPIRED: 0,
      TOKEN_REVOKED: 0,
      INVALID_TOKEN: 0,
      AUTH_SERVICE_UNAVAILABLE: 0,
      ACCOUNT_SUSPENDED: 0,
      FORBIDDEN: 0,
    };
    this.recentAuthFailures = [];
    this.recentLogs = [];
  }

  incrementInFlight() {
    this.inFlightRequests++;
  }

  decrementInFlight() {
    this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
  }

  recordRequest(params: {
    method: string;
    path: string;
    statusCode: number;
    durationMs: number;
    timedOut?: boolean;
  }) {
    const endpoint = normalizeEndpointPath(params.method, params.path);
    const duration = Math.max(0, Math.round(params.durationMs));
    const nowIso = new Date().toISOString();

    this.totalRequests++;
    if (params.statusCode >= 500) {
      this.errors5xx++;
    } else if (params.statusCode >= 400) {
      this.errors4xx++;
    }
    if (params.statusCode === 429) {
      this.rateLimitedCount++;
    }
    if (params.timedOut) {
      this.timeoutCount++;
    }

    this.overallSamples.push(duration);
    if (this.overallSamples.length > 500) {
      this.overallSamples.shift();
    }

    let bucket = this.endpointBuckets.get(endpoint);
    if (!bucket) {
      if (this.endpointBuckets.size >= MAX_ENDPOINT_KEYS) {
        const oldestKey = this.endpointBuckets.keys().next().value;
        if (oldestKey) this.endpointBuckets.delete(oldestKey);
      }
      bucket = {
        count: 0,
        errorCount: 0,
        totalLatencyMs: 0,
        maxLatencyMs: 0,
        samples: [],
        lastSeenAt: nowIso,
      };
      this.endpointBuckets.set(endpoint, bucket);
    }

    bucket.count++;
    if (params.statusCode >= 400) {
      bucket.errorCount++;
    }
    bucket.totalLatencyMs += duration;
    if (duration > bucket.maxLatencyMs) {
      bucket.maxLatencyMs = duration;
    }
    bucket.samples.push(duration);
    if (bucket.samples.length > LATENCY_WINDOW) {
      bucket.samples.shift();
    }
    bucket.lastSeenAt = nowIso;
  }

  recordAuthFailure(reason: AuthFailureReason, endpoint: string, details?: Record<string, any>) {
    this.authFailureCounts[reason] = (this.authFailureCounts[reason] || 0) + 1;
    const sanitizedEndpoint = normalizeEndpointPath('AUTH', endpoint || '/');
    this.recentAuthFailures.unshift({
      timestamp: new Date().toISOString(),
      reason,
      endpoint: sanitizedEndpoint,
    });
    if (this.recentAuthFailures.length > 25) {
      this.recentAuthFailures.pop();
    }
    this.emitLog('warn', 'auth_failure', {
      reason,
      endpoint: sanitizedEndpoint,
      ...(details || {}),
    });
  }

  recordRateLimit(endpoint: string, keyPrefix: string) {
    this.rateLimitedCount++;
    this.emitLog('warn', 'rate_limit_exceeded', {
      endpoint: normalizeEndpointPath('RL', endpoint),
      keyPrefix,
    });
  }

  recordError(event: string, err: unknown, context?: Record<string, any>) {
    const cleanErr = sanitizeTelemetryData(err);
    const cleanCtx = context ? sanitizeTelemetryData(context) : undefined;
    const message =
      typeof cleanErr === 'object' && cleanErr !== null && typeof cleanErr.message === 'string'
        ? cleanErr.message
        : String(cleanErr);
    recordApplicationError(message, event);
    this.emitLog('error', event, {
      error: cleanErr,
      ...(cleanCtx || {}),
    });
  }

  emitLog(level: 'info' | 'warn' | 'error', event: string, details?: Record<string, any>) {
    const safeDetails = details ? (sanitizeTelemetryData(details) as Record<string, any>) : undefined;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      event: scrubString(event),
      ...(safeDetails ? { details: safeDetails } : {}),
    };

    this.recentLogs.unshift(entry);
    if (this.recentLogs.length > 50) {
      this.recentLogs.pop();
    }

    if (process.env.NODE_ENV !== 'test') {
      const serialized = JSON.stringify(entry);
      if (level === 'error') {
        console.error(serialized);
      } else if (level === 'warn') {
        console.warn(serialized);
      } else {
        console.log(serialized);
      }
    }
  }

  getSnapshot(): TelemetrySnapshot {
    const sortedOverall = [...this.overallSamples].sort((a, b) => a - b);
    const avgOverall =
      sortedOverall.length > 0
        ? Math.round(sortedOverall.reduce((sum, n) => sum + n, 0) / sortedOverall.length)
        : 0;

    const endpoints: EndpointMetricSummary[] = Array.from(this.endpointBuckets.entries())
      .map(([endpoint, b]) => {
        const sorted = [...b.samples].sort((a, bVal) => a - bVal);
        return {
          endpoint,
          count: b.count,
          errorCount: b.errorCount,
          avgLatencyMs: b.count > 0 ? Math.round(b.totalLatencyMs / b.count) : 0,
          p95LatencyMs: computePercentile(sorted, 95),
          maxLatencyMs: b.maxLatencyMs,
          lastSeenAt: b.lastSeenAt,
        };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    const authTotal = Object.values(this.authFailureCounts).reduce((a, b) => a + b, 0);

    return {
      startedAt: this.startedAt,
      totalRequests: this.totalRequests,
      inFlightRequests: this.inFlightRequests,
      errors4xx: this.errors4xx,
      errors5xx: this.errors5xx,
      rateLimitedCount: this.rateLimitedCount,
      timeoutCount: this.timeoutCount,
      authFailures: {
        total: authTotal,
        byReason: { ...this.authFailureCounts },
        recent: [...this.recentAuthFailures],
      },
      overallLatencyMs: {
        avg: avgOverall,
        p95: computePercentile(sortedOverall, 95),
        max: sortedOverall.length > 0 ? sortedOverall[sortedOverall.length - 1] : 0,
        sampleCount: sortedOverall.length,
      },
      endpoints,
      recentLogs: [...this.recentLogs],
    };
  }
}

export const telemetryService = new TelemetryStore();
