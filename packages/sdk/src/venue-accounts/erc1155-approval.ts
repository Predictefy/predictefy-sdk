// ERC-1155 operator approval helpers for prediction-market SELL orders. A SELL spends outcome
// tokens, so the maker must call setApprovalForAll(operator, true) before the exchange can move
// them. These helpers only read and detect: nothing here builds, signs or sends an approval.
// The venue binding (token address, operators, prompt, venue error code) lives with the venue
// client. This file mirrors the pure parts of ctf-approval.ts in the venues package, and the SDK
// ctf-approval parity test runs both over one corpus to keep them in step.

import { ValidationError } from '../errors.js';

/** ERC-1155 `isApprovedForAll(address account, address operator)` selector. */
export const IS_APPROVED_FOR_ALL_SELECTOR = '0xe985e9c5' as const;

export type Erc1155OrderSide = 'BUY' | 'SELL';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BOOL_WORD_RE = /^0x0{63}[01]$/i;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isEvmAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

/** 'BUY' | 'SELL' from a relay string or the signed uint8 (0 BUY, 1 SELL); null otherwise. */
export function normalizeErc1155OrderSide(value: unknown): Erc1155OrderSide | null {
  if (value === 0) return 'BUY';
  if (value === 1) return 'SELL';
  if (typeof value !== 'string') return null;
  const side = value.trim().toUpperCase();
  if (side === 'BUY' || side === '0') return 'BUY';
  if (side === 'SELL' || side === '1') return 'SELL';
  return null;
}

/** Read-only `eth_call` envelope for `isApprovedForAll(account, operator)` on `token`. */
export function encodeErc1155IsApprovedForAllCall<T extends string>(
  token: T,
  account: string,
  operator: string,
): { to: T; data: string } {
  if (![account, operator].every(isEvmAddress)) {
    throw new RangeError('isApprovedForAll needs two 20-byte hex addresses');
  }
  const word = (address: string) => address.slice(2).toLowerCase().padStart(64, '0');
  return { to: token, data: `${IS_APPROVED_FOR_ALL_SELECTOR}${word(account)}${word(operator)}` };
}

/** Only an exact 32-byte ABI bool decodes; anything else is null (callers treat as missing). */
export function decodeIsApprovedForAllResult(value: unknown): boolean | null {
  if (typeof value !== 'string' || !BOOL_WORD_RE.test(value)) return null;
  return value.endsWith('1');
}

/** Operators not explicitly `true` in `approvals` (keyed by address, any case). Fails closed:
 *  two spellings of one address with different values throw a ValidationError. */
export function missingErc1155Operators(
  operators: readonly string[],
  approvals: unknown,
): string[] {
  const approved = new Map<string, unknown>();
  for (const [key, value] of Object.entries(asPlainRecord(approvals) ?? {})) {
    const address = key.toLowerCase();
    // Codex r1 P2: a later spelling must never silently overwrite an earlier, different value.
    if (approved.has(address) && !Object.is(approved.get(address), value)) {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `conflicting approval entries for ${address}`,
        retryable: false,
      });
    }
    approved.set(address, value);
  }
  return operators.filter((operator) => approved.get(operator.toLowerCase()) !== true);
}

/** Reads each operator through a read-only `eth_call`; a failing or undecodable read is null. */
export async function readErc1155OperatorApprovals(
  token: string,
  owner: string,
  operators: readonly string[],
  ethCall: (tx: { to: string; data: string }) => Promise<unknown>,
): Promise<Record<string, boolean | null>> {
  const results = await Promise.all(
    operators.map(async (operator) => {
      const call = encodeErc1155IsApprovedForAllCall(token, owner, operator);
      try {
        return [operator, decodeIsApprovedForAllResult(await ethCall(call))] as const;
      } catch {
        return [operator, null] as const;
      }
    }),
  );
  return Object.fromEntries(results);
}

// --- Venue rejection parsing ------------------------------------------------------------------
// Same rules as the venues detector: a sentence must name the conditional token (or an ERC-1155
// approval method), use approval language, say the approval is missing, name no collateral
// token, and not refuse or deny the need. "not enough balance / allowance" stays unmatched.

const CTF_STRUCTURED_CODES = new Set([
  'ctf_approval_required',
  'conditional_token_approval_required',
  'conditional_tokens_approval_required',
  'outcome_token_approval_required',
  'erc1155_approval_required',
  'erc1155_operator_approval_required',
  'erc1155_operator_not_approved',
  'ctf_operator_not_approved',
  'set_approval_for_all_required',
  'erc1155_missing_approval_for_all',
  'erc1155missingapprovalforall',
]);

const EXCHANGE_NAME_RE = /\b(?:neg ?risk ?)?ctf ?exchange\b/g;
const APPROVAL_METHOD_RE = /\b(?:set ?approval ?for ?all|is ?approved ?for ?all)\b/;
const OZ_MISSING_APPROVAL_RE = /\berc ?1155 ?missing ?approval ?for ?all\b/;
const TOKEN_RE =
  /\b(?:conditional ?tokens?|ctf|erc ?1155|outcome ?(?:tokens?|shares?)|position ?tokens?)\b/;
const APPROVAL_RE = /\b(?:approv\w*|allowance)\b/;
// "insufficient", "missing", "lacking", "absent", "revoked", "no" and "without" count only when the
// next words are approval qualifiers ending in an approval noun, so "tokens for approved operator"
// never bridges to approval (Codex r1 P1 #2, r2 P1 #2). A bare "approve" counts only as a positive
// request at the sentence start or after "please", never after a negation (Codex r2 P1 #1).
const MISSING_RE =
  /\b(?:requir\w*|needs?|must|unapproved|n?or approved|not (?:yet )?(?:been )?(?:approved|granted|set|enabled|authori[sz]ed))\b|(?:^ *|\bplease )(?:(?:call|run|grant|set|give) )?(?:approve|set ?approval ?for ?all)\b|\b(?:insufficient|missing|lack(?:s|ing)?|absent|revoked|no|without)(?: of)? (?:(?:the|an?|erc ?1155|ctf|conditional ?tokens?|outcome ?tokens?|token|operator|spender|exchange) ){0,4}(?:approval|allowance|authori[sz]ation|permission|set ?approval ?for ?all)s?\b|\b(?:approval|allowance|authori[sz]ation|operator)s? (?:(?:is|are|was|were|has been|have been) )?(?:insufficient|missing|lacking|absent|revoked)\b/;
const COLLATERAL_RE = /\b(?:p ?usd|usdc(?: ?e)?|collateral|erc ?20)\b/;
const NEGATIVE_RE =
  /\bnot (?:required|needed|necessary|permitted|allowed|supported)\b|\b(?:isn|aren|wasn|weren|doesn|don|didn)['’]?t (?:required|needed|necessary|need)\b|\bno (?:\w+ ){0,3}(?:approval|allowance) (?:is |was )?(?:required|needed|necessary)\b|\balready (?:approved|granted|set|enabled)\b|\b(?:unnecessary|prohibited|forbidden|disallowed)\b|\b(?:does|do) not require\b|\b(?:doesn|don)['’]?t require\b|\bno (?:\w+ ){0,4}required\b|\bset ?approval ?for ?all ?\([^)]*\bfalse\b[^)]*\)/;
// An explicit instruction not to approve ("do not approve", "must not call setApprovalForAll",
// "never grant", "make sure not to approve", "avoid approving", "refrain from calling") is a
// refusal, not a requirement (Codex r1 P1 #1, r2 P1 #1).
const REFUSAL_RE =
  /\b(?:(?:do|does|did|must|should|shall|will|would|may|can|could|need) not|(?:don|doesn|didn|mustn|shouldn|won|wouldn|can|couldn|needn)['’]?t|never|cannot|no need to|not to|to not|no longer|refus(?:e|es|ed|ing) to) (?:\w+ ){0,3}?(?:approve|grant|call|set|authori[sz]e|enable|give|set ?approval ?for ?all)\b|\b(?:avoid(?:s|ed|ing)?|refrain(?:s|ed|ing)? from) (?:\w+ ){0,2}?(?:approving|granting|calling|setting|authori[sz]ing|enabling|giving)\b/;
// A positive confirmation ("operator approved", "operator is approved") says the approval exists,
// so a sentence carrying one never prompts (Codex r1 P1 #2). "not/nor/or approved" stays missing.
const APPROVED_RE =
  /(?<!\b(?:not|nor|or|never) )\b(?:operators?|spenders?|ctf|tokens?|erc ?1155|setapprovalforall)(?: (?:is|are|was|were|has been|have been))? approved\b/;
const SENTENCE_SPLIT_RE = /[;!?\n]|\.(?=\s|$)/;

function namesCtfApprovalGap(sentence: string): boolean {
  if ([COLLATERAL_RE, NEGATIVE_RE, REFUSAL_RE, APPROVED_RE].some((re) => re.test(sentence))) {
    return false;
  }
  if (OZ_MISSING_APPROVAL_RE.test(sentence)) return true;
  const text = sentence.replace(EXCHANGE_NAME_RE, ' ');
  const method = APPROVAL_METHOD_RE.test(text);
  if (!method && !(TOKEN_RE.test(text) && APPROVAL_RE.test(text))) return false;
  return MISSING_RE.test(text);
}

// The venue's own error code (passed by the caller) also counts as a structured code.
function isCtfStructuredCode(value: unknown, extraCodes: ReadonlySet<string>): boolean {
  if (typeof value !== 'string') return false;
  const code = value.trim().toLowerCase().replace(/-/g, '_');
  return CTF_STRUCTURED_CODES.has(code) || extraCodes.has(code);
}

function matchesCtfText(value: unknown, extraCodes: ReadonlySet<string>): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  if (isCtfStructuredCode(normalized, extraCodes)) return true;
  return normalized.replace(/[-_]/g, ' ').split(SENTENCE_SPLIT_RE).some(namesCtfApprovalGap);
}

function matchesCtfRecord(
  record: Record<string, unknown>,
  extraCodes: ReadonlySet<string>,
): boolean {
  const codeFields = [
    record.code,
    record.errorCode,
    record.error_code,
    record.requirement,
    record.approvalRequirement,
    record.approval_requirement,
  ];
  if (codeFields.some((field) => isCtfStructuredCode(field, extraCodes))) return true;
  const textFields = [
    record.errorMsg,
    record.error_msg,
    record.error_message,
    record.error,
    record.message,
    record.detail,
    record.reason,
  ];
  return textFields.some((field) => matchesCtfText(field, extraCodes));
}

/** True when a rejection body says the conditional-token operator approval is missing. The
 *  caller gates on the order side; this only parses text. Never throws on malformed input. */
export function namesErc1155ApprovalGap(
  payload: unknown,
  venueCodes: readonly string[] = [],
): boolean {
  const extraCodes = new Set(venueCodes.map((code) => code.toLowerCase()));
  if (matchesCtfText(payload, extraCodes)) return true;
  const root = asPlainRecord(payload);
  if (!root) return false;
  if (matchesCtfRecord(root, extraCodes)) return true;
  return [asPlainRecord(root.data), asPlainRecord(root.error)].some(
    (nested) => nested !== null && matchesCtfRecord(nested, extraCodes),
  );
}
