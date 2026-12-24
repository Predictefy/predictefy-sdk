// `predictefy trade doctor`: one read-only answer to "what does this setup still need to trade?".
//
// It needs no trading opt-in and no signing key. It only checks which environment variables are
// set, so no secret value and no address derived from one can reach the output. The MCP
// `trade_doctor` tool applies the same rules, and both are tested against one shared fixture.
import type { Command } from 'commander';
import { formatTable } from '../output.js';
import type { CommandContext } from './context.js';

export type TradeDoctorPresence = 'present' | 'missing' | 'unknown';

/** The venue is listed, but every submit to it is refused. */
export type TradeDoctorBlockerCode = 'VENUE_SUBMIT_DISABLED' | 'VENUE_ARTIFACT_BOUNDS_DISABLED';

/** Fixed next-step codes, in the order they are checked. */
export type TradeDoctorStepCode =
  | 'VENUE_NOT_ARMED'
  | TradeDoctorBlockerCode
  | 'VENUE_NOT_BUILDABLE'
  | 'VERIFY_API_KEY_SCOPES'
  | 'ADD_TRADE_SCOPE'
  | 'CHECK_VENUE_ELIGIBILITY'
  | 'SET_VENUE_CREDENTIALS'
  | 'SET_WALLET_SIGNER'
  | 'REVIEW_VENUE_SETUP'
  | 'CONFIRM_APPROVALS_AND_FUNDING';

export interface TradeDoctorVenue {
  venue: string;
  armed: boolean;
  buildable: boolean;
  credentials: TradeDoctorPresence;
  wallet_signer: TradeDoctorPresence;
  approvals: 'unknown';
  funding: 'unknown';
  nextStep: { code: TradeDoctorStepCode; url: string };
}

/** Presence only: env NAMES and one boolean, so no secret value can reach the output. */
export interface TradingEnvPresence {
  venueCredentialNames: readonly string[];
  evmPrivateKey: boolean;
}

export interface TradeDoctorInput {
  scopes: readonly string[] | 'unknown';
  env: TradingEnvPresence;
  isLocalSigningVenue: (venue: string) => boolean;
}

const DOCS_ORIGIN = 'https://docs.predictefy.com';
const API_KEYS_URL = 'https://portal.predictefy.com/keys';

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Read which trading variables are set (non-blank) without keeping any value. */
export function tradingEnvPresence(env: NodeJS.ProcessEnv): TradingEnvPresence {
  return {
    venueCredentialNames: Object.keys(env).filter(
      (name) => name.startsWith('PREDICTEFY_VENUE_CRED_') && Boolean(env[name]?.trim()),
    ),
    evmPrivateKey: Boolean(env.PREDICTEFY_EVM_PRIVATE_KEY?.trim()),
  };
}

/** `present` means every variable the venue needs is set, not that the values work. Omitted
 *  requirements are `unknown`; malformed ones return undefined, so the row is reported invalid. */
function credentialPresence(
  row: Record<string, unknown>,
  slug: string,
  names: readonly string[],
): TradeDoctorPresence | undefined {
  // The service sends null when it has no recorded requirements for a venue.
  if (row.requirements === undefined || row.requirements === null) return 'unknown';
  const requirements = objectOf(row.requirements);
  if (!requirements) return undefined;
  const listed = requirements.credentials;
  if (listed === undefined) return 'unknown';
  if (!Array.isArray(listed)) return undefined;
  const items = Array.from(listed, objectOf);
  const mintsToken = items.some((item) => item?.kind === 'access_token');
  const fields: string[] = [];
  for (const item of items) {
    if (typeof item?.field !== 'string' || !item.field.trim()) return undefined;
    if (typeof item.kind !== 'string' || !item.kind.trim()) return undefined;
    if (item.kind === 'wallet_signer' || item.kind === 'none') continue;
    // The client pair only mints the access token, and submit accepts just the token.
    if (item.kind === 'oauth_client_pair' && mintsToken) continue;
    fields.push(item.field);
  }
  // Caller-signed venues use a key held outside these variables, so its presence is not known.
  if (fields.length === 0 && row.submissionAuth === 'caller-signed') return 'unknown';
  const prefix = `PREDICTEFY_VENUE_CRED_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  // Same name rule as submit: API_KEY -> apiKey.
  const set = new Set(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) =>
        name
          .slice(prefix.length)
          .toLowerCase()
          .replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase()),
      ),
  );
  return fields.every((field) => set.has(field)) ? 'present' : 'missing';
}

/** Only a plain relative docs path is used; anything else falls back to the trading guide. */
function guideLink(row: Record<string, unknown>): string {
  const path = objectOf(row.requirements)?.guideUrl;
  return typeof path === 'string' && /^\/[a-z0-9][a-z0-9/-]*$/i.test(path)
    ? `${DOCS_ORIGIN}${path}`
    : `${DOCS_ORIGIN}/guides/trading/`;
}

/** Every reason submit refuses this venue, whatever else the setup still needs. */
function submitBlockers(row: Record<string, unknown>): TradeDoctorBlockerCode[] {
  const blockers: TradeDoctorBlockerCode[] = [];
  if (row.submit === false) blockers.push('VENUE_SUBMIT_DISABLED');
  if (objectOf(row.gating)?.artifactBounds === false) {
    blockers.push('VENUE_ARTIFACT_BOUNDS_DISABLED');
  }
  return blockers;
}

/** Turn one row of GET /v1/exec/venues into a doctor row; undefined when it is malformed. */
export function evaluateTradeDoctorRow(
  value: unknown,
  input: TradeDoctorInput,
): TradeDoctorVenue | undefined {
  const row = objectOf(value);
  const slug = row?.venue;
  if (!row || typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(slug)) {
    return undefined;
  }
  const gating = objectOf(row.gating);
  const armed = gating?.armed;
  const geoRestricted = gating?.geoRestricted;
  const buildable = objectOf(row.readiness)?.buildable;
  // A missing or mistyped flag makes the row unreadable; it must not pass as a real "false".
  if (typeof armed !== 'boolean' || typeof buildable !== 'boolean') return undefined;
  if (typeof row.submit !== 'boolean' || typeof gating?.artifactBounds !== 'boolean') {
    return undefined;
  }
  if (geoRestricted !== undefined && typeof geoRestricted !== 'boolean') return undefined;
  const credentials = credentialPresence(row, slug, input.env.venueCredentialNames);
  if (credentials === undefined) return undefined;
  const [blocker] = submitBlockers(row);
  const signer: TradeDoctorPresence = !input.isLocalSigningVenue(slug)
    ? 'unknown'
    : input.env.evmPrivateKey
      ? 'present'
      : 'missing';
  const step = (): TradeDoctorStepCode => {
    if (!armed) return 'VENUE_NOT_ARMED';
    // Before buildable: missing artifact bounds are also why such a venue cannot build.
    if (blocker) return blocker;
    if (!buildable) return 'VENUE_NOT_BUILDABLE';
    // Later steps assume a confirmed trade scope, so an unread scope list stops here.
    if (input.scopes === 'unknown') return 'VERIFY_API_KEY_SCOPES';
    if (!input.scopes.includes('trade')) return 'ADD_TRADE_SCOPE';
    // Only an explicit false clears this check, the same rule local signing applies.
    if (geoRestricted !== false) return 'CHECK_VENUE_ELIGIBILITY';
    if (credentials === 'missing') return 'SET_VENUE_CREDENTIALS';
    if (signer === 'missing') return 'SET_WALLET_SIGNER';
    if (credentials === 'unknown' || signer === 'unknown') return 'REVIEW_VENUE_SETUP';
    return 'CONFIRM_APPROVALS_AND_FUNDING';
  };
  const code = step();
  const isKeyStep = code === 'VERIFY_API_KEY_SCOPES' || code === 'ADD_TRADE_SCOPE';
  return {
    venue: slug,
    armed,
    buildable,
    credentials,
    wallet_signer: signer,
    // Nothing here checks approvals or balances, so neither is ever reported as ready.
    approvals: 'unknown',
    funding: 'unknown',
    nextStep: { code, url: isKeyStep ? API_KEYS_URL : guideLink(row) },
  };
}

/** Fixed codes only: upstream error text is never copied into the report. */
export type TradeDoctorIssueCode =
  | 'SCOPES_UNAUTHORIZED'
  | 'SCOPES_UNAVAILABLE'
  | 'VENUES_UNAUTHORIZED'
  | 'VENUES_UNAVAILABLE'
  | 'VENUE_ROW_INVALID'
  | TradeDoctorBlockerCode
  | 'EXEC_BASE_URL_REQUIRED'
  | 'EXEC_BASE_URL_INVALID';

export interface TradeDoctorIssue {
  code: TradeDoctorIssueCode;
  /** Set when the issue is about one readable venue. */
  venue?: string;
}

export interface TradeDoctorReport {
  scopes: string[] | 'unknown';
  venues: TradeDoctorVenue[];
  issues: TradeDoctorIssue[];
}

function issueCode(source: 'SCOPES' | 'VENUES', error: unknown): TradeDoctorIssueCode {
  const failure = objectOf(error);
  if (failure?.code === 'EXEC_BASE_URL_REQUIRED' || failure?.code === 'EXEC_BASE_URL_INVALID') {
    return failure.code;
  }
  return failure?.status === 401 || failure?.status === 403
    ? `${source}_UNAUTHORIZED`
    : `${source}_UNAVAILABLE`;
}

/** Combine both reads. A failed read becomes an issue, never an empty-looking success. */
export function tradeDoctorReport(
  scopesRead: PromiseSettledResult<unknown>,
  venuesRead: PromiseSettledResult<unknown>,
  setup: Omit<TradeDoctorInput, 'scopes'>,
): TradeDoctorReport {
  const issues: TradeDoctorIssue[] = [];
  let scopes: string[] | 'unknown' = 'unknown';
  if (scopesRead.status === 'rejected') {
    issues.push({ code: issueCode('SCOPES', scopesRead.reason) });
  } else {
    const listed = objectOf(scopesRead.value)?.scopes;
    const valid = (scope: unknown): scope is string =>
      typeof scope === 'string' && /^[a-z][a-z0-9:_-]{0,63}$/.test(scope);
    if (Array.isArray(listed) && Array.from(listed).every(valid)) scopes = [...listed];
    else issues.push({ code: 'SCOPES_UNAVAILABLE' });
  }
  const venues: TradeDoctorVenue[] = [];
  if (venuesRead.status === 'rejected') {
    issues.push({ code: issueCode('VENUES', venuesRead.reason) });
  } else if (!Array.isArray(venuesRead.value)) {
    issues.push({ code: 'VENUES_UNAVAILABLE' });
  } else {
    const rows = Array.from(venuesRead.value as unknown[], objectOf);
    for (const row of rows) {
      const venue = evaluateTradeDoctorRow(row, { ...setup, scopes });
      if (!row || !venue) continue;
      venues.push(venue);
      issues.push(...submitBlockers(row).map((code) => ({ code, venue: venue.venue })));
    }
    if (venues.length < rows.length) issues.push({ code: 'VENUE_ROW_INVALID' });
  }
  return { scopes, venues, issues };
}

const ISSUE_TEXT: Readonly<Record<TradeDoctorIssueCode, string>> = {
  SCOPES_UNAUTHORIZED: 'the API key was missing or rejected; set a valid PREDICTEFY_API_KEY',
  SCOPES_UNAVAILABLE: 'the API key scopes could not be read; try again later',
  VENUES_UNAUTHORIZED: 'the execution service rejected the API key',
  VENUES_UNAVAILABLE: 'the execution venues could not be read; this does not mean there are none',
  VENUE_ROW_INVALID: 'the execution service returned a venue row that could not be read',
  VENUE_SUBMIT_DISABLED: 'the execution service does not accept order submission for this venue',
  VENUE_ARTIFACT_BOUNDS_DISABLED:
    'the execution service cannot verify orders for this venue, so submission is refused',
  EXEC_BASE_URL_REQUIRED: 'configure PREDICTEFY_EXEC_BASE_URL to check execution venues',
  EXEC_BASE_URL_INVALID: 'PREDICTEFY_EXEC_BASE_URL is not a valid execution origin',
};

function formatReport({ scopes, venues, issues }: TradeDoctorReport): string {
  const listed = scopes === 'unknown' ? 'unknown' : scopes.join(', ') || 'none';
  const venuesRead = !issues.some(({ code }) => /^(VENUES_|EXEC_)/.test(code));
  const table = formatTable(
    ['venue', 'armed', 'buildable', 'credentials', 'wallet_signer', 'approvals', 'funding', 'next'],
    venues.map((row) => [
      row.venue,
      row.armed,
      row.buildable,
      row.credentials,
      row.wallet_signer,
      row.approvals,
      row.funding,
      row.nextStep.code,
    ]),
  );
  const steps = venues.map((row) => `${row.venue}: ${row.nextStep.code} ${row.nextStep.url}\n`);
  return [
    `API key scopes: ${listed}\n\n`,
    venuesRead ? table : 'Execution venues: unknown\n',
    ...(steps.length > 0 ? ['\nNext steps:\n', ...steps] : []),
    ...(issues.length > 0 ? ['\nIssues:\n'] : []),
    ...issues.map(
      ({ code, venue }) => `${code}${venue ? ` (${venue})` : ''}: ${ISSUE_TEXT[code]}\n`,
    ),
  ].join('');
}

export function registerTradeDoctor(
  context: CommandContext,
  trade: Command,
  isLocalSigningVenue: (venue: string) => boolean,
): void {
  const doctor = trade
    .command('doctor')
    .description('check key scopes, execution venues, and local trading setup (read-only)');
  doctor.action(async () => {
    const sdk = await context.client();
    const [scopes, venues] = await Promise.allSettled([
      sdk.auth.scopes(),
      // Async, because reading `sdk.exec` throws when no execution origin is configured.
      (async () => sdk.exec.execListVenues())(),
    ]);
    const report = tradeDoctorReport(scopes, venues, {
      env: tradingEnvPresence(context.env),
      isLocalSigningVenue,
    });
    const json = doctor.optsWithGlobals<{ json?: boolean }>().json ?? false;
    context.stdout(json ? `${JSON.stringify(report)}\n` : formatReport(report));
    if (report.issues.length > 0) context.setExitCode(1);
  });
}
