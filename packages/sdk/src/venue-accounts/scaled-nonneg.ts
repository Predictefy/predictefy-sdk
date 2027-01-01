import { check as directCheck } from '../direct-transport/adapters/shared.js';

const DIRECT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const MAX_DECIMAL_STR_LEN = 64;
const DIRECT_RECONCILE_TOLERANCE_UNITS = 1_000_000_000_000n; // 1e-6 at 1e18 scale

export interface ScaledNonNeg {
  units: bigint;
  scale: number;
}

export function parseNonNegDecimalStr(raw: unknown): ScaledNonNeg {
  directCheck(
    typeof raw === 'string' && raw.length <= MAX_DECIMAL_STR_LEN && DIRECT_DECIMAL_RE.test(raw),
  );
  const dot = raw.indexOf('.');
  const scale = dot < 0 ? 0 : raw.length - dot - 1;
  const units = BigInt(dot < 0 ? raw : raw.slice(0, dot) + raw.slice(dot + 1));
  return { units, scale };
}

export function compareScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): number {
  const scale = Math.max(a.scale, b.scale);
  const au = a.units * 10n ** BigInt(scale - a.scale);
  const bu = b.units * 10n ** BigInt(scale - b.scale);
  return au < bu ? -1 : au > bu ? 1 : 0;
}

export function addScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): ScaledNonNeg {
  const scale = Math.max(a.scale, b.scale);
  return {
    units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale),
    scale,
  };
}

export function mulScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): ScaledNonNeg {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

export function isDecimalMultipleStr(value: string, step: string): boolean {
  const v = parseNonNegDecimalStr(value);
  const s = parseNonNegDecimalStr(step);
  directCheck(s.units > 0n);
  const scale = Math.max(v.scale, s.scale);
  return (
    (v.units * 10n ** BigInt(scale - v.scale)) % (s.units * 10n ** BigInt(scale - s.scale)) === 0n
  );
}

export function scaledCloseWithinTolerance(a: ScaledNonNeg, b: ScaledNonNeg): boolean {
  const scale = Math.max(a.scale, b.scale, 18);
  const au = a.units * 10n ** BigInt(scale - a.scale);
  const bu = b.units * 10n ** BigInt(scale - b.scale);
  const diff = au >= bu ? au - bu : bu - au;
  const tol = DIRECT_RECONCILE_TOLERANCE_UNITS * 10n ** BigInt(scale - 18);
  return diff <= tol;
}

export function scaledToSafePositiveNumber(val: ScaledNonNeg): number {
  const scalePow = 10n ** BigInt(val.scale);
  const raw =
    val.scale === 0
      ? val.units.toString()
      : `${(val.units / scalePow).toString()}.${(val.units % scalePow).toString().padStart(val.scale, '0')}`;
  const num = Number(raw);
  directCheck(Number.isFinite(num) && num > 0 && num <= Number.MAX_SAFE_INTEGER);
  return num;
}

export function scaledRatioToPrice(numerator: ScaledNonNeg, denominator: ScaledNonNeg): number {
  directCheck(numerator.units > 0n && denominator.units > 0n);
  const precision = 12;
  const scale = Math.max(numerator.scale, denominator.scale);
  const num = numerator.units * 10n ** BigInt(scale - numerator.scale + precision);
  const den = denominator.units * 10n ** BigInt(scale - denominator.scale);
  const scaled = (num + den / 2n) / den;
  const value = Number(scaled) / 10 ** precision;
  directCheck(Number.isFinite(value) && value > 0 && value < 1);
  return value;
}
