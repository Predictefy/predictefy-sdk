// scaled-decimal.test.ts: exactness and edge cases for the decimal math behind the direct
// execution cap checks.
import { describe, expect, it } from '@jest/globals';
import {
  addScaled,
  compareScaled,
  mulScaled,
  scaledToNumber,
  toScaledDecimal,
  type ScaledDecimal,
} from '../src/direct/scaled-decimal.js';

describe('scaled-decimal', () => {
  it.each<[number, bigint, number]>([
    [0, 0n, 0],
    [-0, 0n, 0],
    [42, 42n, 0],
    [0.1, 1n, 1],
    [12.345, 12345n, 3],
    [1e-7, 1n, 7],
    [1.5e-7, 15n, 8],
    [1e21, 10n ** 21n, 0],
    [1.25e21, 125n * 10n ** 19n, 0],
    [1e33, 10n ** 33n, 0], // past the power table
    [Number.MIN_VALUE, 5n, 324],
  ])('reads %s exactly', (n, units, scale) => {
    expect(toScaledDecimal(n)).toEqual({ units, scale });
  });

  it('adds, multiplies and compares exactly at equal and different scales', () => {
    const sum = addScaled(toScaledDecimal(0.1), toScaledDecimal(0.2));
    expect(sum).toEqual({ units: 3n, scale: 1 });
    expect(addScaled(toScaledDecimal(1), toScaledDecimal(0.25))).toEqual({ units: 125n, scale: 2 });
    const product = mulScaled(toScaledDecimal(3), toScaledDecimal(0.1));
    expect(compareScaled(product, toScaledDecimal(0.3))).toBe(0);
    expect(compareScaled(product, toScaledDecimal(0.29))).toBe(1);
    expect(compareScaled(product, toScaledDecimal(0.31))).toBe(-1);
    // One unit apart across a scale gap wider than the power table.
    expect(compareScaled({ units: 10n ** 40n + 1n, scale: 40 }, { units: 1n, scale: 0 })).toBe(1);
  });

  it('round-trips the double range', () => {
    for (const n of [0, 0.3, 1e-7, 1e21, Number.MAX_VALUE, Number.MIN_VALUE]) {
      expect(scaledToNumber(toScaledDecimal(n))).toBe(n);
    }
  });

  it('malformed input throws instead of producing a cap decision', () => {
    for (const n of [NaN, Infinity, -Infinity]) {
      expect(() => toScaledDecimal(n)).toThrow(SyntaxError);
    }
    const one: ScaledDecimal = { units: 1n, scale: 0 };
    const noScale = { units: 1n } as ScaledDecimal;
    const numberUnits = { units: 1, scale: 0 } as unknown as ScaledDecimal;
    expect(() => compareScaled(noScale, noScale)).toThrow(RangeError);
    expect(() => compareScaled(numberUnits, numberUnits)).toThrow(TypeError);
    expect(() => addScaled(one, numberUnits)).toThrow(TypeError);
  });
});
