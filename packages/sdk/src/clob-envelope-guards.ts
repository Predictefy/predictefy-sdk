// Venue-agnostic CLOB signing envelope guards shared by signClobOrder.
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const HASH_OUTCOME_ID_RE = /^(0x[0-9a-fA-F]{64})#([01])$/;

export interface ClobVenueGuardParams {
  venue: string;
  envelope: {
    readonly signerField: string;
    readonly makerMustEqualSigner?: boolean;
    readonly requiredSignatureType?: number;
    readonly requiredBaseToken?: string;
  };
  payload: Record<string, unknown>;
  message: Record<string, unknown>;
  intent: {
    readonly owner: string;
    readonly isBuy: boolean;
    readonly outcomeId?: string;
  };
  sameHex: (left: unknown, right: unknown) => boolean;
  wireInteger: (value: unknown) => number | null;
  refuse: (message: string, venue: string) => Error;
}

/** Enforce per-envelope maker/signatureType and binary outcome-direction invariants before signing. */
export function assertClobVenueSpecificGuards(params: ClobVenueGuardParams): void {
  const { venue, envelope, payload, message, intent, sameHex, wireInteger, refuse } = params;

  if (envelope.makerMustEqualSigner) {
    const declaredMaker = message.maker;
    const declaredSigner = message[envelope.signerField];
    if (!sameHex(declaredMaker, intent.owner) || !sameHex(declaredMaker, declaredSigner)) {
      throw refuse(
        `message.maker '${String(declaredMaker)}' must equal message.${envelope.signerField} and signing account '${intent.owner}'`,
        venue,
      );
    }
  }

  if (envelope.requiredSignatureType !== undefined) {
    const sigType = wireInteger(message.signatureType);
    if (sigType !== envelope.requiredSignatureType) {
      throw refuse(
        `message.signatureType '${String(message.signatureType)}' must be ${envelope.requiredSignatureType} for ${venue}`,
        venue,
      );
    }
  }

  if (envelope.requiredBaseToken !== undefined) {
    assertBinaryHashOutcomeDirection(
      venue,
      envelope.requiredBaseToken,
      payload,
      message,
      intent,
      sameHex,
      refuse,
    );
  }
}

function assertBinaryHashOutcomeDirection(
  venue: string,
  requiredBaseToken: string,
  payload: Record<string, unknown>,
  message: Record<string, unknown>,
  intent: ClobVenueGuardParams['intent'],
  sameHex: (left: unknown, right: unknown) => boolean,
  refuse: (message: string, venue: string) => Error,
): void {
  if (!sameHex(message.baseToken, requiredBaseToken)) {
    throw refuse(
      `message.baseToken '${String(message.baseToken)}' is not the required mainnet USDC collateral`,
      venue,
    );
  }
  const marketHash = message.marketHash;
  if (typeof marketHash !== 'string' || !BYTES32_RE.test(marketHash)) {
    throw refuse(`${venue} message.marketHash must be a bytes32 hex string`, venue);
  }
  if (payload.marketId !== undefined && !sameHex(payload.marketId, marketHash)) {
    throw refuse(
      `${venue} artifact marketId '${String(payload.marketId)}' does not match message.marketHash`,
      venue,
    );
  }
  const expectedSide = intent.isBuy ? 'buy' : 'sell';
  if (payload.side !== expectedSide) {
    throw refuse(
      `${venue} artifact side '${String(payload.side)}' does not match the requested ${expectedSide} intent`,
      venue,
    );
  }
  const outcomeId = payload.outcomeId;
  const match = typeof outcomeId === 'string' ? HASH_OUTCOME_ID_RE.exec(outcomeId) : null;
  if (!match || !sameHex(match[1], marketHash)) {
    throw refuse(
      `${venue} artifact outcomeId '${String(outcomeId)}' must match message.marketHash followed by #0 or #1`,
      venue,
    );
  }
  if (intent.outcomeId !== undefined) {
    const intentMatch =
      typeof intent.outcomeId === 'string' ? HASH_OUTCOME_ID_RE.exec(intent.outcomeId) : null;
    if (!intentMatch || !sameHex(intentMatch[1], match[1]) || intentMatch[2] !== match[2]) {
      throw refuse(
        `${venue} artifact outcomeId '${outcomeId}' does not match the requested outcomeId '${String(intent.outcomeId)}'`,
        venue,
      );
    }
  }
  if (typeof message.isMakerBettingOutcomeOne !== 'boolean') {
    throw refuse(`${venue} message.isMakerBettingOutcomeOne must be boolean`, venue);
  }
  // Buy bets the outcome itself; sell bets the opposite outcome.
  const expectedDirection = intent.isBuy ? match[2] === '0' : match[2] === '1';
  if (message.isMakerBettingOutcomeOne !== expectedDirection) {
    throw refuse(
      `${venue} message.isMakerBettingOutcomeOne (${String(message.isMakerBettingOutcomeOne)}) does not match ${expectedSide} on outcome #${match[2]}`,
      venue,
    );
  }
}
