// Edge cases for the shared ISO timestamp parser and account field readers (#18). They pin the
// calendar, year 0001..9999, timezone and blank-text answers that the fast paths must keep.
import { describe, expect, it } from '@jest/globals';
import {
  decimalField,
  identifier,
  recordArray,
  stringField,
  timestampField,
} from '../src/account/normalize-shared.js';
import { isoTimeMs } from '../src/timestamp.js';

const iso = (value: string): string | null => {
  const ms = isoTimeMs(value, false);
  return ms === null ? null : new Date(ms).toISOString();
};

describe('isoTimeMs', () => {
  it.each([
    ['2026-07-18', '2026-07-18T00:00:00.000Z'],
    ['2026-07-18T01:02', '2026-07-18T01:02:00.000Z'],
    ['2026-07-18T01:02:03', '2026-07-18T01:02:03.000Z'],
    ['2026-07-18T01:02z', '2026-07-18T01:02:00.000Z'],
    ['2026-07-18T01:02+05:30', '2026-07-17T19:32:00.000Z'],
    ['2026-07-18T01:02:03+0530', '2026-07-17T19:32:03.000Z'],
    ['2026-07-18T01:02:03.4-23:59', '2026-07-19T01:01:03.400Z'],
    ['2026-07-18T01:02:03.45Z', '2026-07-18T01:02:03.450Z'],
    ['2026-07-18T01:02:03.4569Z', '2026-07-18T01:02:03.456Z'],
    ['2026-07-18T01:02:03.123456789123Z', '2026-07-18T01:02:03.123Z'],
    ['2000-02-29', '2000-02-29T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['0001-01-01', '0001-01-01T00:00:00.000Z'],
    ['0004-02-29T00:00:00Z', '0004-02-29T00:00:00.000Z'],
    ['0099-12-31T23:59:59+0100', '0099-12-31T22:59:59.000Z'],
    ['0100-01-01T00:00:00Z', '0100-01-01T00:00:00.000Z'],
    ['0001-01-01T02:00:00+02:00', '0001-01-01T00:00:00.000Z'],
    ['9999-12-31T23:59:59.9990Z', '9999-12-31T23:59:59.999Z'],
    ['9999-12-31T23:59:59.9989Z', '9999-12-31T23:59:59.998Z'],
  ])('reads %s', (value, expected) => {
    expect(iso(value)).toBe(expected);
  });

  it.each([
    '',
    ' 2026-07-18',
    '2026-07-18\n',
    '2026-7-18',
    '2026-00-10',
    '2026-13-10',
    '2026-01-00',
    '2026-01-32',
    '2026-02-29',
    '2026-02-30',
    '2024-02-30',
    '1900-02-29',
    '2100-02-29',
    '2026-04-31',
    '2026-07-18T24:00:00Z',
    '2026-07-18T01:60:00Z',
    '2026-07-18T01:02:60Z',
    '2026-07-18T01:02:03.Z',
    '2026-07-18T01:02:03+24:00',
    '0000-01-01',
    '0000-12-31T23:59:59-01:00',
    '0001-01-01T00:00:00+00:01',
    '9999-12-31T23:59:59-00:01',
    '9999-12-31T23:59:59.9999Z',
    '9999-12-31T22:59:59.9990001-01:00',
    '٢026-07-18',
  ])('rejects %p', (value) => {
    expect(isoTimeMs(value, false)).toBeNull();
  });

  it('keeps the engine result for fractions longer than nine digits', () => {
    const value = '2026-07-18T01:02:03.0001234567890Z';
    expect(isoTimeMs(value, false)).toBe(Date.parse(value));
  });

  it('requires a zone only when asked', () => {
    for (const value of ['2026-07-18', '2026-07-18T01:02', '2026-07-18T01:02:03.4']) {
      expect(isoTimeMs(value, true)).toBeNull();
      expect(timestampField({ at: value }, 'at')).toBeNull();
    }
    const zoned = '2026-07-18T01:02:03-0000';
    expect(isoTimeMs(zoned, true)).toBe(Date.UTC(2026, 6, 18, 1, 2, 3));
    expect(timestampField({ at: zoned }, 'at')).toBe(zoned);
    expect(timestampField({ at: 1 }, 'at')).toBeNull();
  });
});

describe('shared account field readers', () => {
  it('recordArray keeps only object entries, in order, by reference', () => {
    const first = { id: 1 };
    const last = Object.create(null) as Record<string, unknown>;
    const rows: unknown[] = [first, null, undefined, 7, 'x', [], [first], () => first];
    rows[20] = last;
    const result = recordArray({ rows }, 'rows');
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(last);
    for (const value of [undefined, null, 'rows', { 0: first, length: 1 }]) {
      expect(recordArray({ rows: value }, 'rows')).toEqual([]);
    }
  });

  it.each(['a', '!', '~', ' a ', '\ta', '\u00e9', '\u{1f600}', '\u007f', '\u0000', '\u200b'])(
    'stringField and identifier keep %p verbatim',
    (value) => {
      expect(stringField({ v: value }, 'v')).toBe(value);
      expect(identifier(value)).toBe(value);
    },
  );

  it.each(['', ' ', '\t\r\n', '\u00a0', '\u2003', '\u3000', '\ufeff'])(
    'stringField and identifier treat %p as absent',
    (value) => {
      expect(stringField({ v: value }, 'v')).toBeNull();
      expect(identifier(value)).toBeNull();
    },
  );

  it('identifier accepts only safe integers among non-strings', () => {
    expect(identifier(42)).toBe('42');
    expect(identifier(-0)).toBe('0');
    for (const value of [1.5, 2 ** 53, Number.NaN, Infinity, null, undefined, {}, true]) {
      expect(identifier(value)).toBeNull();
    }
  });

  it.each([
    ['0', 0],
    ['007.50', 7.5],
    ['.5', 0.5],
    ['5.', 5],
    ['\u00a01.5\n', 1.5],
    ['-.5e+1', -5],
    ['9007199254740993', 9007199254740992],
  ])('decimalField reads %p', (value, expected) => {
    expect(decimalField({ v: value }, 'v')).toBe(expected);
  });

  it.each([
    '',
    ' ',
    '.',
    '..',
    '1.2.3',
    '1 2',
    '1,5',
    '+',
    '1e',
    '1e999',
    '9'.repeat(400),
    '\u0661',
  ])('decimalField refuses %p', (value) => {
    expect(decimalField({ v: value }, 'v')).toBeNull();
  });
});
