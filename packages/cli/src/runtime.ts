const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** 2026-10-05: A captured response body with the HTTP status it arrived under. */
export interface CapturedResponse {
  body: string;
  status: number;
}

export class EnvelopeCapture {
  private captured: CapturedResponse | undefined;

  constructor(private readonly fetchImpl: typeof fetch) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const response = await this.fetchImpl(input, init);
    const body = await response.text();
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
