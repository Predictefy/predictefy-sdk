// error-details.test.ts: server `error.details` survives onto the thrown SDK error, and a
// plan refusal is never reported as a credit problem.
import { describe, it, expect } from '@jest/globals';
import {
  InsufficientCreditsError,
  NotSupportedError,
  PlanRequiredError,
  Predictefy,
  PredictefyError,
  ValidationError,
  WalletApprovalRequiredError,
} from '../src/index.js';
import { execWriteError, mapApiError, sanitizeErrorDetail } from '../src/errors.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const KEY = 'pk_secret_99999';

/** The error a hosted call throws for one `{success:false}` response. */
async function thrownFor(status: number, error: unknown): Promise<PredictefyError> {
  const { fn } = fakeFetch(jsonResponse({ success: false, error }, { status }));
  const client = new Predictefy({ apiKey: KEY, fetch: fn, retryOn429: false });
  const err = await client.polymarket.fetchMarkets().then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(err instanceof PredictefyError)) throw new Error('expected a PredictefyError');
  return err;
}

describe('server error details', () => {
  it('keeps headRevision on 409 REVISION_CONFLICT', async () => {
    const err = await thrownFor(409, {
      code: 'REVISION_CONFLICT',
      message: 'The strategy has a newer revision.',
      details: { headRevision: 7 },
    });
    expect(err).toMatchObject({ status: 409, code: 'REVISION_CONFLICT' });
    expect(err.details?.headRevision).toBe(7);
  });

  it('keeps issues on 400 STRATEGY_INVALID', async () => {
    const issues = [{ code: 'MISSING_EXIT', path: ['rules', 0], fatal: true, hint: null }];
    const err = await thrownFor(400, {
      code: 'STRATEGY_INVALID',
      message: 'The strategy definition is invalid.',
      details: { issues },
    });
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.details).toEqual({ issues });
  });

  it('leaves details undefined when absent or not an object', () => {
    for (const details of [undefined, null, 'text', 7, true, ['a']]) {
      const detail = sanitizeErrorDetail({ code: 'X', message: 'm', details }, KEY, 400);
      expect(detail).toEqual({ code: 'X', message: 'm' });
      expect(mapApiError(400, detail).details).toBeUndefined();
    }
  });

  it('redacts the API key from nested values and field names', async () => {
    const err = await thrownFor(400, {
      code: 'VALIDATION_ERROR',
      message: 'bad input',
      details: { nested: [{ [`field_${KEY}`]: `echo ${KEY}` }], count: 1 },
    });
    expect(err.details).toEqual({
      nested: [{ 'field_[redacted]': 'echo [redacted]' }],
      count: 1,
    });
    expect(JSON.stringify(err)).not.toContain(KEY);
  });

  it('bounds extreme nesting so the typed server error still surfaces', async () => {
    const depth = 50_000;
    const body = `{"success":false,"error":{"code":"VALIDATION_ERROR","message":"deep","details":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}}`;
    const { fn } = fakeFetch(new Response(body, { status: 400 }));
    const client = new Predictefy({ apiKey: KEY, fetch: fn });
    await expect(client.polymarket.fetchMarkets()).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'deep',
    });
  });

  it('keeps details when an order-write error is rebuilt', () => {
    const details = { limit: 3 };
    const key = { value: 'generated', callerSupplied: false };
    for (const status of [429, 503]) {
      const source = mapApiError(status, { code: 'BUSY', message: 'busy', details });
      const err = execWriteError(source, { venue: 'polymarket', executionId: null, key });
      expect(err).not.toBe(source);
      expect(err).toMatchObject({ details });
    }
  });

  it('does not pass unverified wallet-approval details through', () => {
    const err = mapApiError(409, {
      code: 'POLYMARKET_CTF_APPROVAL_REQUIRED',
      message: 'approve',
      details: { spender: '0xunverified' },
    });
    expect(err).toBeInstanceOf(WalletApprovalRequiredError);
    expect(err.details).toBeUndefined();
  });

  it('keeps details on the account credential hint', async () => {
    const details = { capability: 'fills' };
    const { fn } = fakeFetch(
      jsonResponse(
        { success: false, error: { code: 'ACCOUNTS_UNSUPPORTED', message: 'owner only', details } },
        { status: 501 },
      ),
    );
    const client = new Predictefy({ apiKey: KEY, fetch: fn });
    const err: unknown = await client.account
      .fetchFills({ venue: 'kalshi', accountId: 'owner' })
      .catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(NotSupportedError);
    expect(err).toMatchObject({ details, message: expect.stringContaining('venueCredentials') });
  });
});

describe('PLAN_REQUIRED versus INSUFFICIENT_CREDITS', () => {
  it('402 PLAN_REQUIRED throws PlanRequiredError with details and plan guidance', async () => {
    const err = await thrownFor(402, {
      code: 'PLAN_REQUIRED',
      message: 'This feature requires the Pro plan.',
      details: { requiredPlan: 'pro' },
    });
    expect(err).toBeInstanceOf(PlanRequiredError);
    expect(err).not.toBeInstanceOf(InsufficientCreditsError);
    expect(err).toMatchObject({
      name: 'PlanRequiredError',
      status: 402,
      code: 'PLAN_REQUIRED',
      message: 'This feature requires the Pro plan.',
      retryable: false,
      details: { requiredPlan: 'pro' },
      upgradeHint: expect.stringContaining('/v1/billing/subscribe'),
    });
    expect(err).not.toHaveProperty('topUpHint');
    expect(JSON.stringify(err)).not.toMatch(/top up/i);
  });

  it('gives a plan-upgrade message when the server sends none', async () => {
    const err = await thrownFor(402, { code: 'PLAN_REQUIRED' });
    expect(err).toBeInstanceOf(PlanRequiredError);
    expect(err.message).toMatch(/higher plan/i);
  });

  it('maps the 403 plan gate to the same class', async () => {
    const err = await thrownFor(403, { code: 'PLAN_REQUIRED', message: 'requires Pro' });
    expect(err).toBeInstanceOf(PlanRequiredError);
    expect(err).toMatchObject({ status: 403, message: 'requires Pro' });
  });

  it.each([
    ['INSUFFICIENT_CREDITS', { code: 'INSUFFICIENT_CREDITS', message: 'no credits' }],
    ['no code', { message: 'payment required' }],
    ['no error body', undefined],
    ['another code', { code: 'SPEND_CAP_EXCEEDED', message: 'cap' }],
  ])('402 with %s still throws InsufficientCreditsError', async (_name, error) => {
    const err = await thrownFor(402, error);
    expect(err).toBeInstanceOf(InsufficientCreditsError);
    expect(err).toMatchObject({ topUpHint: expect.stringContaining('/v1/billing/checkout') });
  });
});
