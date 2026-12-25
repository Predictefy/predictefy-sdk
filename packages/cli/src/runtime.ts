const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

// Capture runs before the SDK reads a response. Preserve its tighter 429 limits
// and allow larger catalog pages on the ordinary request path.
const RATE_LIMIT = { bytes: 256 * 1024, ms: 2_000 };
const PAGE_LIMIT = { bytes: 32 * 1024 * 1024, ms: 30_000 };

async function readBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const limited = response.status === 429;
  const limit = limited ? RATE_LIMIT : PAGE_LIMIT;
  let timedOut = false;
  const cancel = () => void reader.cancel().catch(() => {});
  const timer = setTimeout(() => {
    timedOut = true;
    cancel();
  }, limit.ms);
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut || (!done && (bytes += value.byteLength) > limit.bytes)) {
        if (!timedOut) cancel();
        // The SDK can still decide whether to retry from the status and headers.
        if (limited) return '';
        throw new Error(timedOut ? 'API response body timed out' : 'API response body too large');
      }
      if (done) return body + decoder.decode();
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/** 2026-10-05: A captured response body with the HTTP status it arrived under. */
export interface CapturedResponse {
  body: string;
  status: number;
}

export class EnvelopeCapture {
  private captured: CapturedResponse | undefined;

  constructor(private readonly fetchImpl: typeof fetch) {}

  readonly fetch: typeof fetch = async (input, init) => {
    // A failed retry must not replay the previous attempt's error envelope.
    this.captured = undefined;
    const response = await this.fetchImpl(input, init);
    const body = await readBody(response);
    // 2026-10-05: the status rides with the body, so --json can tell a server error from a 2xx.
    this.captured = { body, status: response.status };
    // The Response constructor only accepts status codes from 200 to 599.
    if (response.status === 101) return response;
    // Give the SDK an equivalent response after retaining the original bytes.
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  latest(): CapturedResponse | undefined {
    return this.captured;
  }
}

/** A reader such as `head` can close our output early. Node raises that as an uncaught EPIPE with a
 *  stack trace, so ignore it: later writes go nowhere, and the command still finishes its work and
 *  sets its own exit code. Never exit here, because `trade submit` may have an order in flight.
 *  `watch` and `webhooks listen` would run forever with no reader, so a closed stdout sends them
 *  SIGINT, on which they clean up (`webhooks listen` deletes its ephemeral endpoint). No other
 *  command listens for SIGINT, and emitting it without a listener does nothing. */
export function guardClosedOutput(proc: Pick<NodeJS.Process, 'stdout' | 'stderr' | 'emit'>): void {
  let closed = false;
  proc.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    if (closed) return;
    closed = true;
    proc.emit('SIGINT', 'SIGINT');
  });
  // `2>&1 | head` closes both streams.
  proc.stderr.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
}
