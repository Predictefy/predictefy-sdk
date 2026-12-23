import { describe, expect, it } from '@jest/globals';
import { InvalidArgumentError } from 'commander';
import {
  keyValue,
  nonNegativeInteger,
  positiveInteger,
  positiveNumber,
  scoreInteger,
  unitInterval,
} from '../src/args.js';

function expectInvalidArg(fn: () => unknown): void {
  expect(fn).toThrow(InvalidArgumentError);
}

describe('positiveInteger', () => {
  it('accepts valid positive integers', () => {
    expect(positiveInteger('1')).toBe(1);
    expect(positiveInteger('42')).toBe(42);
    expect(positiveInteger('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects zero', () => expectInvalidArg(() => positiveInteger('0')));
  it('rejects negative string', () => expectInvalidArg(() => positiveInteger('-1')));
  it('rejects blank string', () => expectInvalidArg(() => positiveInteger('')));
  it('rejects decimal', () => expectInvalidArg(() => positiveInteger('1.5')));
  it('rejects float string', () => expectInvalidArg(() => positiveInteger('1e2')));
  it('rejects hex literal', () => expectInvalidArg(() => positiveInteger('0x1')));
  it('rejects binary literal', () => expectInvalidArg(() => positiveInteger('0b1')));
  it('rejects octal literal', () => expectInvalidArg(() => positiveInteger('0o1')));
  it('rejects non-numeric text', () => expectInvalidArg(() => positiveInteger('abc')));

  it('rejects unsafe integer (MAX_SAFE_INTEGER + 1)', () => {
    expectInvalidArg(() => positiveInteger(String(Number.MAX_SAFE_INTEGER + 1)));
  });

  it('rejects unsafe integer (very large)', () => {
    expectInvalidArg(() => positiveInteger('99999999999999999'));
  });
});

describe('nonNegativeInteger', () => {
  it('accepts zero', () => expect(nonNegativeInteger('0')).toBe(0));
  it('accepts positive integers', () => expect(nonNegativeInteger('100')).toBe(100));
  it('accepts MAX_SAFE_INTEGER', () => {
    expect(nonNegativeInteger('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects negative string', () => expectInvalidArg(() => nonNegativeInteger('-1')));
  it('rejects blank string', () => expectInvalidArg(() => nonNegativeInteger('')));
  it('rejects decimal', () => expectInvalidArg(() => nonNegativeInteger('1.5')));
  it('rejects hex literal', () => expectInvalidArg(() => nonNegativeInteger('0x1')));
  it('rejects binary literal', () => expectInvalidArg(() => nonNegativeInteger('0b1')));
  it('rejects octal literal', () => expectInvalidArg(() => nonNegativeInteger('0o1')));
  it('rejects non-numeric text', () => expectInvalidArg(() => nonNegativeInteger('abc')));

  it('rejects unsafe integer (MAX_SAFE_INTEGER + 1)', () => {
    expectInvalidArg(() => nonNegativeInteger(String(Number.MAX_SAFE_INTEGER + 1)));
  });
});

describe('positiveNumber', () => {
  it('accepts positive decimals', () => {
    expect(positiveNumber('0.5')).toBe(0.5);
    expect(positiveNumber('1')).toBe(1);
    expect(positiveNumber('1.5')).toBe(1.5);
    expect(positiveNumber('1e3')).toBe(1000);
    expect(positiveNumber('.5')).toBe(0.5);
  });

  it('rejects blank string', () => expectInvalidArg(() => positiveNumber('')));
  it('rejects whitespace-only string', () => expectInvalidArg(() => positiveNumber('   ')));
  it('rejects zero', () => expectInvalidArg(() => positiveNumber('0')));
  it('rejects negative', () => expectInvalidArg(() => positiveNumber('-1')));
  it('rejects hex literal', () => expectInvalidArg(() => positiveNumber('0x1')));
  it('rejects binary literal', () => expectInvalidArg(() => positiveNumber('0b1')));
  it('rejects octal literal', () => expectInvalidArg(() => positiveNumber('0o1')));
  it('rejects Infinity string', () => expectInvalidArg(() => positiveNumber('Infinity')));
  it('rejects NaN string', () => expectInvalidArg(() => positiveNumber('NaN')));
  it('rejects non-numeric text', () => expectInvalidArg(() => positiveNumber('abc')));
});

describe('unitInterval', () => {
  it('accepts 0', () => expect(unitInterval('0')).toBe(0));
  it('accepts 0.5', () => expect(unitInterval('0.5')).toBe(0.5));
  it('accepts 1', () => expect(unitInterval('1')).toBe(1));
  it('accepts .75', () => expect(unitInterval('.75')).toBe(0.75));

  it('rejects blank string', () => expectInvalidArg(() => unitInterval('')));
  it('rejects whitespace-only string', () => expectInvalidArg(() => unitInterval('   ')));
  it('rejects negative', () => expectInvalidArg(() => unitInterval('-0.1')));
  it('rejects greater than 1', () => expectInvalidArg(() => unitInterval('1.1')));
  it('rejects hex literal', () => expectInvalidArg(() => unitInterval('0x1')));
  it('rejects binary literal', () => expectInvalidArg(() => unitInterval('0b1')));
  it('rejects octal literal', () => expectInvalidArg(() => unitInterval('0o0')));
  it('rejects Infinity string', () => expectInvalidArg(() => unitInterval('Infinity')));
  it('rejects NaN string', () => expectInvalidArg(() => unitInterval('NaN')));
  it('rejects non-numeric text', () => expectInvalidArg(() => unitInterval('abc')));
});

describe('scoreInteger', () => {
  it('accepts integers in [0, 100]', () => {
    expect(scoreInteger('0')).toBe(0);
    expect(scoreInteger('50')).toBe(50);
    expect(scoreInteger('100')).toBe(100);
  });

  it('rejects out-of-range and non-integer inputs', () => {
    for (const bad of [
      '-1',
      '101',
      '50.5',
      'abc',
      '',
      ' 50',
      '50 ',
      '1e2',
      '0x10',
      '99999999999999999',
    ]) {
      expectInvalidArg(() => scoreInteger(bad));
    }
  });
});

describe('keyValue', () => {
  it('parses a simple string value', () => {
    expect(keyValue('foo=bar')).toEqual({ foo: 'bar' });
  });

  it('parses a JSON boolean', () => {
    expect(keyValue('active=true')).toEqual({ active: true });
  });

  it('parses a JSON number', () => {
    expect(keyValue('count=42')).toEqual({ count: 42 });
  });

  it('accumulates repeated calls', () => {
    const first = keyValue('a=1');
    const second = keyValue('b=2', first);
    expect(second).toEqual({ a: 1, b: 2 });
  });

  it('rejects missing equals sign', () => expectInvalidArg(() => keyValue('noequalssign')));
  it('rejects empty key', () => expectInvalidArg(() => keyValue('=value')));

  it('rejects __proto__', () => expectInvalidArg(() => keyValue('__proto__=bad')));
  it('rejects constructor', () => expectInvalidArg(() => keyValue('constructor=bad')));
  it('rejects prototype', () => expectInvalidArg(() => keyValue('prototype=bad')));

  it('allows a key that merely contains "proto" as a substring', () => {
    expect(keyValue('protoVersion=1')).toEqual({ protoVersion: 1 });
  });
});
