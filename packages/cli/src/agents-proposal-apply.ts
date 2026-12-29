// Shared review-then-apply plan for Trading Agent proposals. `agents-v2 proposal approve` and
// `agents proposals apply` both use it, so the reviewed base and the rolling series targets are
// verified the same way before any write.
import { UsageError } from './args.js';
import { record, type Fields } from './agents-contract.js';
import { validateStrategyDefinitionTargets } from './agents-ta1b.js';

export interface ProposalApplyOptions {
  expectedParentRevision?: number;
  baseDefinitionHash?: string;
  newAgent?: boolean;
  name?: string;
}

export interface ProposalApplyPlan {
  body: Fields;
  /** Checks the immutable proposal read just before the apply request. */
  validate: (data: Fields) => void;
}

const MISMATCH =
  'Proposal ID, base revision or definition hash did not match. Review the proposal again.';

/** Build the apply body and the pre-apply check, or refuse an inconsistent flag set. */
export function planProposalApply(
  proposalId: string,
  options: ProposalApplyOptions,
): ProposalApplyPlan {
  const { expectedParentRevision, baseDefinitionHash, newAgent, name } = options;
  if (newAgent === true) {
    if (expectedParentRevision !== undefined || baseDefinitionHash !== undefined) {
      throw new UsageError(
        'Do not pass --expected-parent-revision or --base-definition-hash with --new-agent.',
      );
    }
  } else {
    if (expectedParentRevision === undefined || baseDefinitionHash === undefined) {
      throw new UsageError(
        'Supply both --expected-parent-revision and --base-definition-hash, or pass --new-agent for a new strategy proposal.',
      );
    }
    if (name !== undefined) {
      throw new UsageError('--name is only allowed with --new-agent.');
    }
  }
  const body: Fields =
    newAgent === true
      ? { expectedParentRevision: null, ...(name === undefined ? {} : { name }) }
      : { expectedParentRevision };
  // Verify the immutable proposal first, including any rolling series targets in after,
  // then let the server compare the current head atomically.
  const validate = ({ proposal: current }: Fields): void => {
    if (!record(current) || current.id !== proposalId) {
      throw new UsageError(MISMATCH);
    }
    if (newAgent === true) {
      if (
        current.strategyId !== null ||
        current.baseRevision !== null ||
        current.baseDefinitionHash !== null ||
        !record(current.newAgent)
      ) {
        throw new UsageError('Proposal is not a new-agent proposal. Review the proposal again.');
      }
    } else if (
      current.baseRevision !== expectedParentRevision ||
      current.baseDefinitionHash !== baseDefinitionHash
    ) {
      throw new UsageError(MISMATCH);
    }
    if (current.after !== undefined) {
      const targetCheck = validateStrategyDefinitionTargets(current.after);
      if (!targetCheck.ok) {
        throw new UsageError(`Invalid proposal target: ${targetCheck.error}`);
      }
    }
  };
  return { body, validate };
}
