// venue-accounts-sxbet-body-cancel.test.ts: two resource-safety regressions in the SX Bet client.
// 1. A recognized non-2xx failure is re-wrapped in a synthetic Response, so the original
//    response body (one tee branch after clone()) must be cancelled, fire-and-forget.
// 2. drainMassCancel must not spread a venue-sized array onto the JS argument stack.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { SxbetAccountClient } from '../src/venue-accounts/sxbet.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const API = 'https://api.toronto.sx.bet';

function makeClient(fetchImpl: typeof fetch) {
  return new SxbetAccountClient({
    credentials: { privateKey: PRIVATE_KEY, apiKey: 'sx-v3-key' },
    fetchImpl,
    baseUrl: API,
    clock: () => 1_735_689_000_000,
    apiVersion: 'v3',
  });
}

/** A non-2xx SX Bet failure whose body is a real ReadableStream with a spy underlying source. */
function failureResponse(): { response: Response; sourceCancel: jest.Mock } {
  const sourceCancel = jest.fn();
  const payload = new TextEncoder().encode(
    JSON.stringify({ status: 'failure', errorCode: 'MARKET_NOT_ACTIVE' }),
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
      controller.close();
    },
    cancel: sourceCancel as unknown as () => void,
  });
  return { response: new Response(stream, { status: 400 }), sourceCancel };
}

/**
 * Lets the event loop turn so a leaked rejection surfaces inside the running test.
 * jest-circus fails the active test on any unhandledRejection, so no listener is needed.
 */
async function settleEventLoop(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

type CancelFactory = () => unknown;

/** Runs cancelAllOrders against a non-2xx failure whose body.cancel() is `cancel`. */
async function cancelAllWithBodyCancel(cancel: CancelFactory) {
  const spy = jest.spyOn(ReadableStream.prototype, 'cancel').mockImplementation(function () {
    return cancel() as Promise<void>;
  });
  const { response } = failureResponse();
  const client = makeClient(async () => response);
  try {
    await expect(client.cancelAllOrders()).rejects.toMatchObject({ code: 'MARKET_NOT_ACTIVE' });
  } finally {
    // Leave the spy in place for the caller's call-count assertion.
  }
  return spy;
}

describe('sxbet non-2xx error response body', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('cancels the original body once and preserves the venue error', async () => {
    const spy = await cancelAllWithBodyCancel(() => Promise.resolve());
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('reads body and cancel exactly once and calls cancel on the original body', async () => {
    const { response } = failureResponse();
    const receivers: unknown[] = [];
    const cancelBody = {};
    const reads = { body: 0, cancel: 0 };
    Object.defineProperty(cancelBody, 'cancel', {
      get() {
        reads.cancel++;
        return function (this: unknown) {
          receivers.push(this);
          return Promise.resolve();
        };
      },
    });
    Object.defineProperty(response, 'body', {
      get() {
        reads.body++;
        return cancelBody;
      },
    });
    const client = makeClient(async () => response);
    await expect(client.cancelAllOrders()).rejects.toMatchObject({ code: 'MARKET_NOT_ACTIVE' });
    await settleEventLoop();
    expect(reads).toEqual({ body: 1, cancel: 1 });
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(cancelBody);
  });

  it('does not wait on a cancel() promise that never settles', async () => {
    const spy = await cancelAllWithBodyCancel(() => new Promise(() => {}));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejecting cancel() without an unhandled rejection', async () => {
    const spy = await cancelAllWithBodyCancel(() => Promise.reject(new Error('cancel boom')));
    await settleEventLoop();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('keeps the venue error when cancel() throws synchronously', async () => {
    const spy = await cancelAllWithBodyCancel(() => {
      throw new Error('sync boom');
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('suppresses a thrown rejected promise from cancel()', async () => {
    await cancelAllWithBodyCancel(() => {
      throw Promise.reject(new Error('thrown promise'));
    });
    await settleEventLoop();
  });

  describe('hostile promise returned or thrown from cancel()', () => {
    const hostile = () => {
      throw new Error('hostile species');
    };
    class HostileSubclass extends Promise<never> {
      static override get [Symbol.species](): PromiseConstructor {
        return hostile() as never;
      }
    }
    const speciesOf = () => Object.getOwnPropertyDescriptor(HostileSubclass, Symbol.species);
    const modes = [
      { mode: 'returned', deliver: (p: Promise<never>) => p },
      {
        mode: 'thrown',
        deliver: (p: Promise<never>): never => {
          throw p;
        },
      },
    ];

    it.each(modes)(
      'handles a non-extensible promise with an inherited hostile species constructor ($mode)',
      async ({ deliver }) => {
        const species = speciesOf();
        const rejected = HostileSubclass.reject(new Error('non-extensible')) as Promise<never>;
        Object.preventExtensions(rejected);
        expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toBeUndefined();
        const spy = await cancelAllWithBodyCancel(() => deliver(rejected));
        await settleEventLoop();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toBeUndefined();
        expect(speciesOf()).toEqual(species);
      },
    );

    it.each(modes)(
      'handles a constructor getter that throws a second rejected promise ($mode)',
      async ({ deliver }) => {
        let getterCalls = 0;
        const descriptor = {
          get() {
            getterCalls++;
            throw Promise.reject(new Error('second rejection'));
          },
          set: undefined,
          configurable: true,
        };
        const rejected = Promise.reject(new Error('first rejection'));
        Object.defineProperty(rejected, 'constructor', descriptor);
        const spy = await cancelAllWithBodyCancel(() => deliver(rejected));
        await settleEventLoop();
        expect(spy).toHaveBeenCalledTimes(1);
        // Shadowing runs before `then`, so the hostile getter is never invoked.
        expect(getterCalls).toBe(0);
        expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toEqual({
          ...descriptor,
          enumerable: false,
        });
      },
    );
  });

  it.each(['returned', 'thrown'])(
    'handles a non-extensible promise with an inherited throwing constructor getter without masking (%s)',
    async (mode) => {
      const getter = () => {
        throw Promise.reject(new Error('second rejection'));
      };
      const proto = Object.create(Promise.prototype, {
        constructor: { get: getter, configurable: true },
      });
      const savedProtoCtor = Object.getOwnPropertyDescriptor(proto, 'constructor');
      const rejected = Promise.reject(new Error('first rejection'));
      Object.setPrototypeOf(rejected, proto);
      Object.preventExtensions(rejected);
      const spy = await cancelAllWithBodyCancel(() => {
        if (mode === 'thrown') throw rejected;
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(proto, 'constructor')).toEqual(savedProtoCtor);
    },
  );

  it.each(['returned', 'thrown'])(
    'shadows an extensible intermediate prototype over a non-configurable ancestor throwing getter (%s)',
    async (mode) => {
      let getterCalls = 0;
      const ancestor = Object.create(Promise.prototype);
      Object.defineProperty(ancestor, 'constructor', {
        get: () => {
          getterCalls += 1;
          throw Promise.reject(new Error('ancestor second rejection'));
        },
        configurable: false,
      });
      const intermediate = Object.create(ancestor);
      const rejected = Promise.reject(new Error('intermediate first rejection'));
      Object.setPrototypeOf(rejected, intermediate);
      Object.preventExtensions(rejected);
      const spy = await cancelAllWithBodyCancel(() => {
        if (mode === 'thrown') throw rejected;
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getterCalls).toBe(0);
      expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(intermediate, 'constructor')).toBeUndefined();
    },
  );

  it.each(['returned', 'thrown'])(
    'shadows a configurable throwing constructor getter on Promise.prototype (%s)',
    async (mode) => {
      const original = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
      let getterCalls = 0;
      let descriptorAfterCancel: PropertyDescriptor | undefined;
      const rejected = Promise.reject(new Error('promise-proto first rejection'));
      Object.preventExtensions(rejected);
      const hostileDesc: PropertyDescriptor = {
        get() {
          getterCalls += 1;
          throw new Error('hostile Promise.prototype constructor');
        },
        set: undefined,
        enumerable: false,
        configurable: true,
      };
      try {
        const spy = await cancelAllWithBodyCancel(() => {
          // Install unconditionally right as cancelResponseBody runs synchronously, then
          // verify restoration and restore original on the next microtask before async awaiters run.
          Object.defineProperty(Promise.prototype, 'constructor', hostileDesc);
          queueMicrotask(() => {
            descriptorAfterCancel = Object.getOwnPropertyDescriptor(
              Promise.prototype,
              'constructor',
            );
            if (original) Object.defineProperty(Promise.prototype, 'constructor', original);
          });
          if (mode === 'thrown') throw rejected;
          return rejected;
        });
        await settleEventLoop();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(getterCalls).toBe(0);
        expect(descriptorAfterCancel).toEqual(hostileDesc);
      } finally {
        if (original) Object.defineProperty(Promise.prototype, 'constructor', original);
      }
    },
  );

  it.each(['returned', 'thrown'])(
    'terminates cleanly on a cyclic Proxy prototype chain whose target inherits a throwing getter (%s)',
    async (mode) => {
      let protoReads = 0;
      let getterCalls = 0;
      const ancestor = Object.create(Promise.prototype);
      Object.defineProperty(ancestor, 'constructor', {
        get() {
          getterCalls += 1;
          throw Promise.reject(new Error('cyclic target getter rejection'));
        },
        configurable: false,
      });
      const cyclicProto: object = new Proxy(Object.create(ancestor), {
        getPrototypeOf() {
          protoReads += 1;
          return cyclicProto;
        },
      });
      const rejected = Promise.reject(new Error('cyclic proto rejection'));
      Object.setPrototypeOf(rejected, cyclicProto);
      Object.preventExtensions(rejected);
      const spy = await cancelAllWithBodyCancel(() => {
        if (mode === 'thrown') throw rejected;
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(protoReads).toBeLessThanOrEqual(2);
      expect(getterCalls).toBe(0);
      expect(Object.getOwnPropertyDescriptor(cyclicProto, 'constructor')).toBeUndefined();
    },
  );

  it('does not write constructor onto a normal intermediate prototype over Promise.prototype', async () => {
    const target = Object.create(Promise.prototype);
    const intermediate = new Proxy(target, {
      deleteProperty() {
        return false;
      },
    });
    const rejected = Promise.reject(new Error('normal intermediate rejection'));
    Object.setPrototypeOf(rejected, intermediate);
    Object.preventExtensions(rejected);
    const spy = await cancelAllWithBodyCancel(() => rejected);
    await settleEventLoop();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(Object.getOwnPropertyDescriptor(target, 'constructor')).toBeUndefined();
    expect(rejected.constructor).toBe(Promise);
  });

  it.each(['returned', 'thrown'])(
    'shadows an extensible prototype when a throwing constructor getter sits beyond hop 32 (%s)',
    async (mode) => {
      let getterCalls = 0;
      const deepAncestor = Object.create(Promise.prototype);
      Object.defineProperty(deepAncestor, 'constructor', {
        get() {
          getterCalls += 1;
          throw Promise.reject(new Error('deep ancestor getter rejection'));
        },
        configurable: false,
      });
      let chain: object = deepAncestor;
      for (let i = 0; i < 34; i += 1) {
        chain = Object.create(chain);
      }
      const rejected = Promise.reject(new Error('deep chain rejection'));
      Object.setPrototypeOf(rejected, chain);
      Object.preventExtensions(rejected);
      const spy = await cancelAllWithBodyCancel(() => {
        if (mode === 'thrown') throw rejected;
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getterCalls).toBe(0);
      expect(Object.getOwnPropertyDescriptor(chain, 'constructor')).toBeUndefined();
    },
  );

  it.each(['returned', 'thrown'])(
    'handles a native promise with a spoofed Symbol.toStringTag and hostile constructor getter (%s)',
    async (mode) => {
      let getterCalls = 0;
      const getter = () => {
        getterCalls += 1;
        throw new Error('hostile tagged constructor');
      };
      const rejected = Promise.reject(new Error('tagged rejection'));
      Object.defineProperty(rejected, Symbol.toStringTag, {
        value: 'NotAPromise',
        configurable: true,
      });
      Object.defineProperty(rejected, 'constructor', { get: getter, configurable: true });
      const savedCtor = Object.getOwnPropertyDescriptor(rejected, 'constructor');
      const spy = await cancelAllWithBodyCancel(() => {
        if (mode === 'thrown') throw rejected;
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getterCalls).toBe(0);
      expect(Object.getOwnPropertyDescriptor(rejected, 'constructor')).toEqual(savedCtor);
    },
  );

  describe('rejecting cancel() promise with a hostile constructor', () => {
    const hostile = () => {
      throw new Error('hostile constructor');
    };
    function hostileCtor(): object {
      const ctor = function Hostile() {};
      Object.defineProperty(ctor, Symbol.species, { get: hostile, configurable: true });
      return ctor;
    }

    const cases: Array<{
      name: string;
      build: (p: Promise<never>) => () => void;
    }> = [
      {
        name: 'writable non-configurable own constructor',
        build: (p) => {
          const descriptor = { value: hostileCtor(), writable: true, configurable: false };
          Object.defineProperty(p, 'constructor', descriptor);
          return () =>
            expect(Object.getOwnPropertyDescriptor(p, 'constructor')).toEqual({
              ...descriptor,
              enumerable: false,
            });
        },
      },
      {
        name: 'configurable read-only own constructor',
        build: (p) => {
          const descriptor = { value: hostileCtor(), writable: false, configurable: true };
          Object.defineProperty(p, 'constructor', descriptor);
          return () =>
            expect(Object.getOwnPropertyDescriptor(p, 'constructor')).toEqual({
              ...descriptor,
              enumerable: false,
            });
        },
      },
      {
        name: 'configurable getter constructor',
        build: (p) => {
          const descriptor = { get: hostile, set: undefined, configurable: true };
          Object.defineProperty(p, 'constructor', descriptor);
          return () =>
            expect(Object.getOwnPropertyDescriptor(p, 'constructor')).toEqual({
              ...descriptor,
              enumerable: false,
            });
        },
      },
      {
        name: 'inherited constructor getter',
        build: (p) => {
          const proto = Object.create(Promise.prototype, {
            constructor: { get: hostile, configurable: true },
          });
          Object.setPrototypeOf(p, proto);
          return () => expect(Object.getOwnPropertyDescriptor(p, 'constructor')).toBeUndefined();
        },
      },
      {
        name: 'locked constructor with a configurable [Symbol.species]',
        build: (p) => {
          const ctor = hostileCtor();
          Object.defineProperty(p, 'constructor', {
            value: ctor,
            writable: false,
            configurable: false,
          });
          const species = Object.getOwnPropertyDescriptor(ctor, Symbol.species);
          return () => {
            expect(Object.getOwnPropertyDescriptor(ctor, Symbol.species)).toEqual(species);
            expect(Object.getOwnPropertyDescriptor(p, 'constructor')).toMatchObject({
              value: ctor,
              writable: false,
              configurable: false,
            });
          };
        },
      },
    ];

    it.each(cases)('is handled and restored: $name', async ({ build }) => {
      let assertRestored!: () => void;
      const spy = await cancelAllWithBodyCancel(() => {
        const rejected = Promise.reject(new Error('hostile cancel'));
        assertRestored = build(rejected);
        return rejected;
      });
      await settleEventLoop();
      expect(spy).toHaveBeenCalledTimes(1);
      assertRestored();
    });
  });
});

describe('sxbet drainMassCancel with a very large page', () => {
  it('accumulates 150,000 cancelled orders in order without a stack overflow', async () => {
    const total = 150_000;
    const ids = Array.from({ length: total }, (_, i) => `0x${i.toString(16).padStart(64, '0')}`);
    const body = JSON.stringify({
      status: 'success',
      data: {
        cancelledSubmitted: ids.map((orderId) => ({ orderId, commandId: 'c' })),
        hasMore: false,
      },
    });
    const client = makeClient(
      async () =>
        new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const result = await client.cancelAllOrders();
    expect(result.cancelledCount).toBe(total);
    expect(result.hasMore).toBe(false);
    expect(result.orders.map((order) => order.orderHash)).toEqual(ids);
  });
});
