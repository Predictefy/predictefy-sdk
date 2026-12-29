// bounded-body.ts: (#12) a capped text read for the SDK responses that do not go through
// HttpClient's decode (history replay NDJSON and the venue deposit bridge).
import { NetworkError } from './errors.js';

/** A web stream, or the async-iterable Node stream an injected node-fetch returns. */
interface StreamBody {
  getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
  destroy?: () => void;
}

/** True for an object whose stream members, where present, are functions. */
function isStreamBody(value: unknown): value is StreamBody {
  if (typeof value !== 'object' || value === null) return false;
  const optionalFunction = (member: unknown): boolean =>
    member === undefined || typeof member === 'function';
  return (
    (!('getReader' in value) || optionalFunction(value.getReader)) &&
    (!(Symbol.asyncIterator in value) || optionalFunction(value[Symbol.asyncIterator])) &&
    (!('destroy' in value) || optionalFunction(value.destroy))
  );
}

/** Read a response body as text, holding at most about `maxBytes` of it. A larger body is
 *  cancelled and throws RESPONSE_TOO_LARGE. Undefined when the body dies mid-read, so each
 *  caller keeps its own truncated-body error; `rethrow` surfaces the read error instead. A
 *  hand-built response with no stream falls back to text(), where the size can only be checked
 *  after the read. */
export async function readBoundedText(
  res: Response,
  maxBytes: number,
  rethrow = false,
): Promise<string | undefined> {
  const tooLarge = (): NetworkError =>
    new NetworkError({
      status: res.status,
      code: 'RESPONSE_TOO_LARGE',
      message: `response body exceeded ${maxBytes} bytes`,
      retryable: false,
    });
  // Widened first: an injected fetch can hand back a body that is not a web stream.
  const rawBody: unknown = res.body;
  const body = isStreamBody(rawBody) ? rawBody : undefined;
  const iterate = body?.[Symbol.asyncIterator];
  let next: () => Promise<{ done?: boolean; value?: Uint8Array | string }>;
  let stop: () => void;
  if (typeof body?.getReader === 'function') {
    const reader = body.getReader();
    next = () => reader.read();
    // Not awaited: a cancel that never settles must not hold back the error.
    stop = () => void reader.cancel().catch(() => {});
  } else if (body && iterate) {
    const iterator = iterate.call(body);
    next = () => iterator.next();
    stop = () => {
      body.destroy?.();
      void iterator.return?.().catch(() => {});
    };
  } else {
    const text = await res.text().catch((err: unknown) => {
      if (rethrow) throw err;
      return undefined;
    });
    if (text !== undefined && new TextEncoder().encode(text).byteLength > maxBytes) {
      throw tooLarge();
    }
    return text;
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value = '' } = await next();
      if (done) return text + decoder.decode();
      const isText = typeof value === 'string';
      bytes += isText ? encoder.encode(value).byteLength : value.byteLength;
      if (bytes > maxBytes) break;
      text += isText ? value : decoder.decode(value, { stream: true });
    }
  } catch (err) {
    if (rethrow) throw err;
    return undefined;
  }
  stop();
  throw tooLarge();
}
