export class ApiResponseError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly isHtmlResponse: boolean;
  public readonly contentType: string;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      isHtmlResponse?: boolean;
      contentType?: string;
    }
  ) {
    super(message);
    this.name = 'ApiResponseError';
    this.status = options?.status ?? 0;
    this.code = options?.code ?? 'API_RESPONSE_ERROR';
    this.isHtmlResponse = options?.isHtmlResponse === true;
    this.contentType = options?.contentType ?? '';
  }
}

export function extractApiErrorMessage(body: any, fallbackMessage: string): string {
  if (body && typeof body === 'object') {
    if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
      return body.error.message.trim();
    }
    if (typeof body.error === 'string' && body.error.trim()) {
      return body.error.trim();
    }
    if (typeof body.message === 'string' && body.message.trim()) {
      return body.message.trim();
    }
  }
  return fallbackMessage;
}

export function isProxyWarmupHtml(rawText: string): boolean {
  if (!rawText) return false;
  return (
    /warmup_start_time|__aistudio_warmup_failed|<title>\s*(?:Warming up|Starting Server)\.\.\.\s*<\/title>/i.test(rawText)
  );
}

export function isProxyCookieCheckHtml(rawText: string, res?: Pick<Response, 'redirected' | 'url'>): boolean {
  if (res && Boolean((res as any).redirected && typeof res.url === 'string' && res.url.includes('__cookie_check'))) {
    return true;
  }
  if (!rawText) return false;
  return /__cookie_check\.html|_aistudio-iframe|AUTH_FLOW_TEST_COOKIE_NAME|__SECURE-aistudio_auth_flow_may_set_cookies|authFlowTestCookieIsSet/i.test(
    rawText
  );
}

/**
 * Safely parses an API Response as JSON without throwing raw `Unexpected token '<'` SyntaxErrors
 * when an HTML fallback page, proxy redirect, or non-JSON gateway error is returned.
 */
export async function parseApiJsonResponse<T = any>(
  res: Response,
  fallbackMessage: string
): Promise<T> {
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();

  if ((res as any).type === 'opaqueredirect' || res.status === 0) {
    throw new ApiResponseError(
      'Preview proxy redirected the API request before it reached the Apaibay commerce backend. Please reload the page and try again.',
      {
        status: res.status || 0,
        code: 'PROXY_SESSION_REDIRECT',
        isHtmlResponse: true,
        contentType,
      }
    );
  }

  const rawText = await res.text();
  const trimmed = rawText.trim();

  const looksLikeHtml =
    contentType.includes('text/html') ||
    /^<!doctype\b/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed) ||
    trimmed.startsWith('<');

  if (looksLikeHtml) {
    if (isProxyWarmupHtml(rawText)) {
      throw new ApiResponseError(
        `Preview backend is still warming up or restarting (HTTP ${res.status || 200} warmup page). Please wait a moment and click Publish again—your product details and uploaded media remain saved in the form.`,
        {
          status: res.status,
          code: 'PROXY_WARMING_UP',
          isHtmlResponse: true,
          contentType,
        }
      );
    }

    if (isProxyCookieCheckHtml(rawText, res)) {
      throw new ApiResponseError(
        `Preview session check intercepted the API request (HTTP ${res.status || 200} HTML redirect). Please reload the page and try again—your entered product details and uploaded media remain saved in the form.`,
        {
          status: res.status,
          code: 'PROXY_SESSION_REDIRECT',
          isHtmlResponse: true,
          contentType,
        }
      );
    }

    if (res.status === 403 && /<title>\s*403 Forbidden\s*<\/title>/i.test(rawText)) {
      throw new ApiResponseError(
        'Action denied (HTTP 403 Forbidden). Please confirm your seller account is verified and signed in, or reload the preview session and try again.',
        {
          status: res.status,
          code: 'FORBIDDEN_RESPONSE',
          isHtmlResponse: true,
          contentType,
        }
      );
    }

    const redirectInfo =
      (res as any).redirected && typeof res.url === 'string' && res.url
        ? ` redirected to ${res.url}`
        : '';
    throw new ApiResponseError(
      `Product API returned HTML instead of JSON (HTTP ${res.status || 200}${redirectInfo}). The request did not reach the Apaibay commerce backend—please ensure the backend server is running and reload the page before retrying.`,
      {
        status: res.status,
        code: 'NON_JSON_HTML_RESPONSE',
        isHtmlResponse: true,
        contentType,
      }
    );
  }

  if (!trimmed) {
    throw new ApiResponseError(
      `${fallbackMessage} (Server returned an empty response with HTTP ${res.status || 0}.)`,
      {
        status: res.status,
        code: 'EMPTY_RESPONSE',
        contentType,
      }
    );
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 140);
    throw new ApiResponseError(
      `Server returned an invalid non-JSON response (HTTP ${res.status || 0}${contentType ? `, ${contentType}` : ''}): ${snippet || fallbackMessage}`,
      {
        status: res.status,
        code: 'INVALID_JSON_RESPONSE',
        contentType,
      }
    );
  }
}
