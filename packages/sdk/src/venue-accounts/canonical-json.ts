function isPlainObject(value: object): boolean {
  const prototype: object | null = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;

  // Fetch can return objects from another JavaScript realm.
  const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return (
    typeof constructor === 'function' &&
    constructor.prototype === prototype &&
    Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
  );
}

/** Compare with a trusted JSON template, keeping EIP-712 field arrays in index order. */
export function equalCanonicalJson(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object') return false;

  const isArray = Array.isArray(expected);
  if (isArray !== Array.isArray(actual) || (!isArray && !isPlainObject(actual))) return false;

  const expectedKeys = Reflect.ownKeys(expected);
  if (Reflect.ownKeys(actual).length !== expectedKeys.length) return false;

  return expectedKeys.every((key) => {
    if (key === '__proto__') return false;
    const actualProperty = Object.getOwnPropertyDescriptor(actual, key);
    const expectedProperty = Object.getOwnPropertyDescriptor(expected, key)!;
    return (
      actualProperty !== undefined &&
      Object.hasOwn(actualProperty, 'value') &&
      actualProperty.enumerable === expectedProperty.enumerable &&
      equalCanonicalJson(actualProperty.value, expectedProperty.value)
    );
  });
}
