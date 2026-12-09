// helpers.ts — injected fetch fakes for the SDK tests. Zero network: every test
// queues Response objects and inspects the recorded calls.

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** Build a JSON Response (global since Node 18). */
export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

/** A success envelope Response: { success: true, data, ...extra }. */
export function ok(data: unknown, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ success: true, data, ...extra });
}

/** Build the server's always-quotable error envelope. */
export function apiError(
  status: number,
  code: string,
  message: string,
  opts: { retryable?: boolean; requestId?: string; headers?: Record<string, string> } = {},
): Response {
  return jsonResponse(
    {
      success: false,
      error: {
        code,
        message,
        retryable: opts.retryable ?? false,
        requestId: opts.requestId ?? 'sdk-test-request-id',
      },
    },
    { status, headers: opts.headers },
  );
}

/** A fetch fake that shifts queued responses (or throws queued Errors) and records calls. */
export function fakeFetch(...queue: Array<Response | Error>): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const next = queue.shift();
    if (!next) throw new Error('fakeFetch: no queued response');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fn, calls };
}

/** Parse a recorded call's URL into path + params for assertions. */
export function parseUrl(url: string): { origin: string; path: string; params: URLSearchParams } {
  const u = new URL(url);
  return { origin: u.origin, path: u.pathname, params: u.searchParams };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Pure base58 encoder for tests without requiring an on-chain library dependency. */
export function encodeBase58(source: Uint8Array): string {
  if (source.length === 0) return '';
  const digits = [0];
  for (let i = 0; i < source.length; i++) {
    let carry = source[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let str = '';
  for (let i = 0; i < source.length && source[i] === 0; i++) {
    str += '1';
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    str += BASE58_ALPHABET[digits[i]!];
  }
  return str;
}
