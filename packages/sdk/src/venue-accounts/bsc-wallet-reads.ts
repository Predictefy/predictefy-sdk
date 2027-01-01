import { Interface, formatUnits, getAddress, isAddress } from 'ethers';
import type { AccountBalanceRow } from '../account/types.js';
import { NetworkError, ValidationError } from '../errors.js';
import { finiteNumber } from './shared.js';

export const BSC_CHAIN_ID = 56;
export const BSC_USDT_ADDRESS = getAddress('0x55d398326f99059ff775485246999027b3197955');
export const BSC_USD1_ADDRESS = getAddress('0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d');

const BALANCE_OF_IFACE = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
]);
const HEX_DATA_RE = /^0x[0-9a-fA-F]+$/;

export interface BscTokenSpec {
  readonly currency: string;
  readonly address: string;
  readonly decimals: number;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function walletValidation(exchange: string, message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange,
  });
}

export function invalidVenuePayload(exchange: string, message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange,
  });
}

export function requireChecksumAddress(
  value: unknown,
  exchange: string,
  field = 'walletAddress',
): string {
  if (typeof value !== 'string' || !isAddress(value.trim())) {
    throw walletValidation(exchange, `${field} must be a valid 42-character EVM address`);
  }
  try {
    return getAddress(value.trim());
  } catch {
    throw walletValidation(exchange, `${field} must be a valid 42-character EVM address`);
  }
}

export function parsePageNumber(value: unknown, exchange: string, defaultPage = 1): number {
  if (value === undefined) return defaultPage;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw walletValidation(exchange, 'page must be a positive safe integer');
  }
  return value;
}

export function parsePageLimit(
  value: unknown,
  exchange: string,
  defaultLimit: number,
  maxLimit: number,
): number {
  if (value === undefined) return defaultLimit;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maxLimit) {
    throw walletValidation(exchange, `limit must be an integer between 1 and ${maxLimit}`);
  }
  return value;
}

export function nonEmptyId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

export function nonNegNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

export function probabilityNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 && parsed <= 1 ? parsed : null;
}

export function epochOrIsoToIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = finiteNumber(value);
    if (numeric !== null && numeric > 0) return epochOrIsoToIso(numeric);
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return null;
}

export function encodeBalanceOfCall(owner: string): string {
  return BALANCE_OF_IFACE.encodeFunctionData('balanceOf', [owner]);
}

export function decodeBalanceOfResult(
  rawHex: unknown,
  decimals: number,
  exchange: string,
): { rawUnits: string; amount: number } {
  if (typeof rawHex !== 'string' || !HEX_DATA_RE.test(rawHex)) {
    throw invalidVenuePayload(exchange, 'ERC-20 balanceOf returned invalid hex data');
  }
  let decoded: unknown;
  try {
    decoded = BALANCE_OF_IFACE.decodeFunctionResult('balanceOf', rawHex)[0];
  } catch {
    throw invalidVenuePayload(exchange, 'ERC-20 balanceOf returned undecodable data');
  }
  if (typeof decoded !== 'bigint' || decoded < 0n) {
    throw invalidVenuePayload(exchange, 'ERC-20 balanceOf returned an invalid integer');
  }
  const amount = Number(formatUnits(decoded, decimals));
  if (!Number.isFinite(amount) || amount < 0) {
    throw invalidVenuePayload(exchange, 'ERC-20 balanceOf exceeded finite precision');
  }
  return { rawUnits: decoded.toString(), amount };
}

export async function fetchBscErc20Balances(args: {
  venue: string;
  exchange: string;
  accountId: string;
  tokens: readonly BscTokenSpec[];
  asOf: string;
  assertChain: () => Promise<void>;
  ethCall: (to: string, data: string) => Promise<string>;
}): Promise<AccountBalanceRow[]> {
  await args.assertChain();
  const calldata = encodeBalanceOfCall(args.accountId);
  const rows: AccountBalanceRow[] = [];
  for (const token of args.tokens) {
    const hex = await args.ethCall(token.address, calldata);
    const { rawUnits, amount } = decodeBalanceOfResult(hex, token.decimals, args.exchange);
    rows.push({
      venue: args.venue,
      accountId: args.accountId,
      currency: token.currency,
      kind: 'collateral',
      total: amount,
      available: amount,
      locked: 0,
      asOf: args.asOf,
      raw: {
        chainId: BSC_CHAIN_ID,
        tokenAddress: token.address,
        decimals: token.decimals,
        rawBalance: rawUnits,
      },
    });
  }
  return rows;
}

interface OldestFirstLruNode<K, V> {
  key: K;
  value: V;
  prev?: OldestFirstLruNode<K, V>;
  next?: OldestFirstLruNode<K, V>;
}

/** Bounded O(1) LRU cache whose `keys()` yields least- to most-recently used. */
export class OldestFirstLruCache<K, V> {
  private readonly nodes = new Map<K, OldestFirstLruNode<K, V>>();
  private head?: OldestFirstLruNode<K, V>;
  private tail?: OldestFirstLruNode<K, V>;
  constructor(private readonly cap: number) {}
  get size(): number {
    return this.nodes.size;
  }
  has(key: K): boolean {
    return this.nodes.has(key);
  }
  get(key: K): V | undefined {
    const node = this.nodes.get(key);
    if (!node) return undefined;
    if (node !== this.tail) {
      this.unlink(node);
      this.append(node);
    }
    return node.value;
  }
  set(key: K, value: V): void {
    const existing = this.nodes.get(key);
    if (existing) {
      existing.value = value;
      if (existing !== this.tail) {
        this.unlink(existing);
        this.append(existing);
      }
      return;
    }
    if (this.nodes.size >= this.cap && this.head) this.delete(this.head.key);
    const node: OldestFirstLruNode<K, V> = { key, value };
    this.nodes.set(key, node);
    this.append(node);
  }
  delete(key: K): boolean {
    const node = this.nodes.get(key);
    if (!node) return false;
    this.unlink(node);
    this.nodes.delete(key);
    return true;
  }
  *keys(): IterableIterator<K> {
    for (let node = this.head; node; node = node.next) yield node.key;
  }
  private unlink(node: OldestFirstLruNode<K, V>): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    node.prev = undefined;
    node.next = undefined;
  }
  private append(node: OldestFirstLruNode<K, V>): void {
    node.prev = this.tail;
    node.next = undefined;
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
  }
}
