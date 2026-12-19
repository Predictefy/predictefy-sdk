// bounded-body.ts: (#12) the stream shapes readBoundedText accepts, and how it fails closed.
import { describe, expect, it, jest } from '@jest/globals';
import { readBoundedText } from '../src/bounded-body.js';

/** A hand-built response: only the members readBoundedText reads. */
function response(body: unknown, text = 'fallback'): Response {
  const res = new Response(null, { status: 200 });
  Object.defineProperty(res, 'body', { value: body });
  Object.defineProperty(res, 'text', { value: () => Promise.resolve(text) });
  return res;
}

async function* chunks(...parts: string[]): AsyncGenerator<string> {
  for (const part of parts) {
    await Promise.resolve();
    yield part;
  }
}

describe('readBoundedText', () => {
  it.each([
    null,
    undefined,
    7,
    'stream',
    [],
    new Array(3),
    {},
    { getReader: 'no' },
    { [Symbol.asyncIterator]: 1 },
  ])('reads text() when the body is not a stream: %j', async (body) => {
    await expect(readBoundedText(response(body), 100)).resolves.toBe('fallback');
  });

  it('keeps the size cap on the text() fallback', async () => {
    await expect(readBoundedText(response({ getReader: null }), 3)).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
  });

  it('keeps interleaved async-iterable reads separate', async () => {
    await expect(
      Promise.all([
        readBoundedText(response(chunks('a', 'b', 'c')), 3),
        readBoundedText(response(chunks('x', 'y', 'z')), 3),
      ]),
    ).resolves.toEqual(['abc', 'xyz']);
  });

  it('destroys an async-iterable body that passes the cap mid-drain', async () => {
    const destroy = jest.fn();
    const body = Object.assign(chunks('ab', 'cd'), { destroy });
    await expect(readBoundedText(response(body), 3)).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when the body dies mid-drain', async () => {
    async function* dying(): AsyncGenerator<string> {
      yield 'a';
      throw new Error('socket closed');
    }
    await expect(readBoundedText(response(dying()), 100)).resolves.toBeUndefined();
  });
});
