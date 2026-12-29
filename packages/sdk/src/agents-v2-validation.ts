import { NetworkError, ValidationError } from './errors.js';

export type Guard<T> = (value: unknown) => value is T;
export type Parsed<G> = G extends Guard<infer T> ? T : never;
type Fields = Record<string, Guard<unknown>>;
type Values<F> = { [K in keyof F]: Parsed<F[K]> };

export function refuse(message: string, code = 'VALIDATION_ERROR'): never {
  throw new ValidationError({ status: 400, code, message, retryable: false });
}

export function invalidResponse(): never {
  throw new NetworkError({
    status: 0,
    code: 'INVALID_RESPONSE',
    message: 'Invalid agents-v2 response',
    retryable: false,
  });
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Reject values that would disappear, change, or run caller code during serialization.
// Fetch can produce plain JSON in a different realm from the SDK.
export function safeJson(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  const proto: unknown = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  if (proto !== null) {
    if (typeof proto !== 'object' || 'toJSON' in proto) return false;
    const ctor: unknown = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
    if (
      typeof ctor !== 'function' ||
      ctor.prototype !== proto ||
      Function.prototype.toString.call(ctor) !== String(array ? Array : Object)
    )
      return false;
  } else if (array) return false;
  for (const key of keys) {
    if (array && key === 'length') continue;
    if (
      typeof key !== 'string' ||
      key === '__proto__' ||
      key === 'prototype' ||
      key === 'constructor'
    )
      return false;
    if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, 'value') ||
      !safeJson(descriptor.value, depth + 1)
    )
      return false;
  }
  return true;
}

// Keep the wire types and the runtime checks together. No implicit defaults or coercion.
export function shape<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
): Guard<Values<R> & Partial<Values<O>>> {
  const fields: Fields = { ...required, ...optional };
  const keys = Object.keys(required);
  return (v): v is Values<R> & Partial<Values<O>> =>
    record(v) &&
    keys.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every((k) => Object.hasOwn(fields, k) && fields[k]?.(v[k]));
}

export function dictionary<T>(guard: Guard<T>): Guard<Record<string, T>> {
  return (v): v is Record<string, T> => record(v) && Object.values(v).every(guard);
}

export function list<T>(guard: Guard<T>, min = 0, max = Number.MAX_SAFE_INTEGER): Guard<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.length >= min && v.length <= max && v.every(guard);
}

export function either<G extends Guard<unknown>[]>(...guards: G): Guard<Parsed<G[number]>> {
  return (v): v is Parsed<G[number]> => guards.some((g) => g(v));
}

export function refine<T>(guard: Guard<T>, test: (value: T) => boolean): Guard<T> {
  return (v): v is T => guard(v) && test(v);
}

export function oneOf<const T extends (string | number | boolean | null)[]>(
  ...values: T
): Guard<T[number]> {
  return (v): v is T[number] => values.some((item) => item === v);
}

export function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (v): v is T | null => v === null || guard(v);
}

export const str = (v: unknown): v is string => typeof v === 'string';
export const text = refine(str, (v) => v.trim().length > 0);
export const bool = (v: unknown): v is boolean => typeof v === 'boolean';
export const uuid = refine(str, (v) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v));
export const hash = refine(str, (v) => /^[a-f0-9]{64}$/.test(v));
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export function int(min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): Guard<number> {
  return (v): v is number => finite(v) && Number.isSafeInteger(v) && v >= min && v <= max;
}
export const count = int(0);
export const revision = int(1, 2147483647);
export const percent = refine(finite, (v) => v >= 0 && v <= 100);
export const timestamp = refine(str, (v) => {
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      v,
    ) ||
    !Number.isFinite(Date.parse(v))
  )
    return false;
  // Date.parse alone rolls impossible dates like February 30 into March.
  const day = v.slice(0, 10);
  return new Date(day).toISOString().startsWith(day);
});

export const limit = int(1, 100);
export const cursor = refine(text, (v) => v.length <= 1000 && !/[\s\p{Cc}]/u.test(v));
export const pagination = { limit, cursor };
export const page = shape({ limit, nextCursor: nullable(cursor) });
export const mode = oneOf('alerts', 'paper');
export const language = oneOf('pfy-rule@1');
export const source = refine(
  text,
  (v) =>
    v.length <= 8192 &&
    new TextEncoder().encode(v).length <= 8192 &&
    !/[\r\uFEFF\u2028\u2029\p{Bidi_Control}\p{Cs}]/u.test(v) &&
    v.split('\n').every((line) => /^[\t -~]*(?:\/\/[^\p{Cc}]*)?$/u.test(line)),
);
