import { isProxyWarmupHtml } from './httpResponse';

export const SESSION_EXPIRED_EVENT = 'apaibay:auth-session-expired';

export interface AuthSessionEventDetail {
  message: string;
  code: 'MISSING_TOKEN' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED' | 'INVALID_TOKEN' | 'SESSION_EXPIRED';
}

export class SessionExpiredError extends Error {
  public readonly code: AuthSessionEventDetail['code'];
  public readonly requiresReauth = true;

  constructor(
    message: string = 'Your session has expired. Please sign in again to continue.',
    code: AuthSessionEventDetail['code'] = 'SESSION_EXPIRED'
  ) {
    super(message);
    this.name = 'SessionExpiredError';
    this.code = code;
  }
}

export function isSessionExpiredError(err: unknown): err is SessionExpiredError {
  return (
    err instanceof SessionExpiredError ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as any).name === 'SessionExpiredError' || (err as any).requiresReauth === true))
  );
}

export interface TokenBearingUser {
  uid: string;
  getIdToken: (forceRefresh?: boolean) => Promise<string>;
}

export interface AuthenticatedFetchOptions extends RequestInit {
  timeoutMs?: number;
  idempotentRetry?: boolean;
  maxTransientRetries?: number;
  optionalAuth?: boolean;
  dispatchSessionEvent?: boolean;
}

export interface ExecuteAuthenticatedFetchParams {
  url: string;
  options?: AuthenticatedFetchOptions;
  getUser: () => TokenBearingUser | null;
  fetchImpl: typeof fetch;
}

export function dispatchSessionExpiredNotification(detail: AuthSessionEventDetail): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent<AuthSessionEventDetail>(SESSION_EXPIRED_EVENT, { detail }));
    } catch {
      // Ignore in restricted runtimes
    }
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;

  let externalAbortHandler: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalAbortHandler = () => controller.abort();
      externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(500, timeoutMs));

  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal && externalAbortHandler) {
      externalSignal.removeEventListener('abort', externalAbortHandler);
    }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 502 || status === 503 || status === 504;
}

async function isTransientWarmupResponse(res: Response): Promise<boolean> {
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) {
    return false;
  }
  try {
    const cloned = res.clone();
    const text = await cloned.text();
    return isProxyWarmupHtml(text);
  } catch {
    return false;
  }
}

function shouldRetryTransient(method: string, options?: AuthenticatedFetchOptions): boolean {
  const upper = (method || 'GET').toUpperCase();
  if (upper === 'GET' || upper === 'HEAD') return true;
  return options?.idempotentRetry === true;
}

async function safeReadErrorPayload(res: Response): Promise<{ code?: string; message?: string; retryWithRefresh?: boolean }> {
  try {
    const cloned = res.clone();
    const json = await cloned.json();
    if (json && typeof json === 'object') {
      if (json.error && typeof json.error === 'object') {
        return {
          code: json.error.code,
          message: json.error.message,
          retryWithRefresh: json.error.retryWithRefresh,
        };
      }
      if (typeof json.error === 'string') {
        return { message: json.error };
      }
    }
  } catch {
    // Non-JSON error body
  }
  return {};
}

export async function executeAuthenticatedFetch(params: ExecuteAuthenticatedFetchParams): Promise<Response> {
  const { url, options = {}, getUser, fetchImpl } = params;
  const {
    timeoutMs = 15000,
    idempotentRetry,
    maxTransientRetries = 1,
    optionalAuth = false,
    dispatchSessionEvent = true,
    headers: rawHeaders,
    ...restInit
  } = options;

  const method = (restInit.method || 'GET').toUpperCase();
  const user = getUser();

  if (!user && !optionalAuth) {
    const detail: AuthSessionEventDetail = {
      code: 'MISSING_TOKEN',
      message: 'Your session has ended. Please sign in again to continue.',
    };
    if (dispatchSessionEvent) dispatchSessionExpiredNotification(detail);
    throw new SessionExpiredError(detail.message, detail.code);
  }

  const acquireToken = async (forceRefresh: boolean): Promise<string | null> => {
    const currentUser = getUser();
    if (!currentUser) return null;
    try {
      return await currentUser.getIdToken(forceRefresh);
    } catch {
      if (!forceRefresh) {
        try {
          return await currentUser.getIdToken(true);
        } catch {
          return null;
        }
      }
      return null;
    }
  };

  let token: string | null = null;
  if (user) {
    token = await acquireToken(false);
    if (!token && !optionalAuth) {
      const detail: AuthSessionEventDetail = {
        code: 'TOKEN_EXPIRED',
        message: 'Your sign-in session expired. Please sign in again to resume.',
      };
      if (dispatchSessionEvent) dispatchSessionExpiredNotification(detail);
      throw new SessionExpiredError(detail.message, detail.code);
    }
  }

  let hasAttemptedTokenRefresh = false;
  let transientAttempt = 0;
  let warmupAttempt = 0;
  const allowTransientRetry = shouldRetryTransient(method, options);
  const maxTransient = allowTransientRetry ? Math.max(0, maxTransientRetries) : 0;
  const maxWarmupRetries =
    allowTransientRetry && maxTransient > 0 ? Math.max(maxTransient, 3) : 0;

  while (true) {
    const mergedHeaders = new Headers(rawHeaders || {});
    if (token) {
      mergedHeaders.set('Authorization', `Bearer ${token}`);
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        url,
        {
          credentials: 'same-origin',
          ...restInit,
          method,
          headers: mergedHeaders,
        },
        timeoutMs
      );
    } catch (networkErr: any) {
      const isAbort = networkErr?.name === 'AbortError';
      if (transientAttempt < maxTransient && !(restInit.signal && restInit.signal.aborted)) {
        transientAttempt++;
        await sleepMs(250 * transientAttempt);
        continue;
      }
      if (isAbort) {
        throw new Error('Request timed out. Your data is safe—please check your connection and try again.');
      }
      throw new Error(networkErr?.message || 'Network connection error. Please try again.');
    }

    // Handle 401 token expiration/revocation cleanly
    if (response.status === 401) {
      const errInfo = await safeReadErrorPayload(response);

      if (errInfo.code === 'TOKEN_REVOKED') {
        const detail: AuthSessionEventDetail = {
          code: 'TOKEN_REVOKED',
          message: errInfo.message || 'Your session was revoked or signed out. Please sign in again.',
        };
        if (dispatchSessionEvent && !optionalAuth) dispatchSessionExpiredNotification(detail);
        if (!optionalAuth) {
          throw new SessionExpiredError(detail.message, detail.code);
        }
        return response;
      }

      if (!hasAttemptedTokenRefresh && getUser()) {
        hasAttemptedTokenRefresh = true;
        const freshToken = await acquireToken(true);
        if (freshToken) {
          token = freshToken;
          continue;
        }
      }

      if (!optionalAuth) {
        const code: AuthSessionEventDetail['code'] =
          errInfo.code === 'INVALID_TOKEN'
            ? 'INVALID_TOKEN'
            : errInfo.code === 'MISSING_TOKEN'
            ? 'MISSING_TOKEN'
            : 'TOKEN_EXPIRED';
        const detail: AuthSessionEventDetail = {
          code,
          message: errInfo.message || 'Your sign-in session expired. Please sign in again to continue.',
        };
        if (dispatchSessionEvent) dispatchSessionExpiredNotification(detail);
        throw new SessionExpiredError(detail.message, detail.code);
      }
      return response;
    }

    // Handle bounded transient retry for safe/idempotent requests
    if (isTransientHttpStatus(response.status) && transientAttempt < maxTransient) {
      transientAttempt++;
      await sleepMs(300 * transientAttempt);
      continue;
    }

    // Handle proxy warmup HTML pages (e.g. nginx converting 502/503/504 into HTTP 200 /warmup.html during backend restart)
    if (warmupAttempt < maxWarmupRetries && (await isTransientWarmupResponse(response))) {
      warmupAttempt++;
      await sleepMs(600 * warmupAttempt);
      continue;
    }

    return response;
  }
}
