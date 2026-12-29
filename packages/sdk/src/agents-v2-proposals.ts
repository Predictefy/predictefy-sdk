import {
  type Parsed,
  count,
  either,
  hash,
  int,
  language,
  list,
  mode,
  nullable,
  oneOf,
  refine,
  revision,
  shape,
  source,
  str,
  text,
  timestamp,
  uuid,
} from './agents-v2-validation.js';
import {
  condition,
  conditionId,
  definition,
  fieldGuard,
  match,
  target,
} from './agents-v2-strategies.js';

export const note = refine(str, (v) => Array.from(v).length <= 500);
export const kind = oneOf('definition', 'rules', 'code');
export const status = oneOf('proposed', 'applied', 'rejected', 'expired', 'superseded');

const change = either(
  refine(
    shape({ op: oneOf('set_param'), path: text, after: int() }),
    (v) => v.path.startsWith('/params/') && fieldGuard(v.path)?.(v.after) === true,
  ),
  shape({ op: oneOf('set_mode'), after: mode }),
  refine(shape({ op: oneOf('set_advanced'), path: text, after: nullable(int()) }), (v) => {
    const guard = fieldGuard(v.path);
    return v.path.startsWith('/advanced/') && !!guard && (v.after === null || guard(v.after));
  }),
  shape({ op: oneOf('set_match'), after: match }),
  shape({ op: oneOf('put_condition'), after: condition }),
  shape({ op: oneOf('remove_condition'), id: conditionId }),
  shape({ op: oneOf('upgrade_schema'), after: oneOf(2) }),
);
const changes = list(change, 1, 20);
const patch = refine(text, (v) => v.length <= 16384 && new TextEncoder().encode(v).length <= 16384);
const code = either(shape({ source }), shape({ patch }), shape({ remove: oneOf(true) }));
export const proposalRequest = either(
  shape({ baseRevision: revision, changes }, { code, note }),
  shape({ baseRevision: revision, code }, { changes, note }),
);
export type AgentProposalRequest = Parsed<typeof proposalRequest>;

const cents = shape({ before: nullable(int()), after: nullable(int()) });
const riskImpact = shape({
  level: oneOf('lower', 'neutral', 'higher'),
  exposureCents: cents,
  lossCents: cents,
  modeChange: nullable(shape({ before: mode, after: mode })),
  notes: list(str),
});
const codeCheck = shape({
  language,
  status: oneOf('valid'),
  sourceHash: hash,
  irHash: hash,
  rules: list(oneOf('allowEntry', 'entrySize', 'shouldExit')),
  inputs: list(text),
  nodeCount: count,
});
const digest = shape({ sourceHash: hash });
const details = { path: str, label: str, unit: nullable(str) };
const targetValue = nullable(target);
const diff = either(
  shape({ ...details, op: oneOf('set_param'), before: nullable(int()), after: int() }),
  shape({ ...details, op: oneOf('set_mode'), before: mode, after: mode }),
  shape({ ...details, op: oneOf('set_venues'), before: list(text), after: list(text) }),
  shape({
    ...details,
    op: oneOf('add_target', 'remove_target', 'replace_target'),
    before: targetValue,
    after: targetValue,
  }),
  shape({
    ...details,
    op: oneOf('upgrade_schema'),
    path: oneOf('/schemaVersion'),
    before: oneOf(1),
    after: oneOf(2),
  }),
  shape({ ...details, op: oneOf('set_advanced'), before: nullable(int()), after: nullable(int()) }),
  shape({ ...details, op: oneOf('set_match'), before: nullable(match), after: match }),
  shape({
    ...details,
    op: oneOf('put_condition', 'remove_condition'),
    before: nullable(condition),
    after: nullable(condition),
  }),
  shape({
    ...details,
    op: oneOf('set_code'),
    path: oneOf('/code'),
    before: nullable(digest),
    after: nullable(digest),
    unit: oneOf(null),
  }),
);

export const proposal = refine(
  shape({
    id: uuid,
    status,
    strategyId: nullable(uuid),
    baseRevision: nullable(revision),
    baseDefinitionHash: nullable(hash),
    newAgent: nullable(shape({ templateSlug: text })),
    before: nullable(definition),
    after: definition,
    changes: list(diff, 0, 21),
    explanation: str,
    riskImpact,
    expiresAt: timestamp,
    createdAt: timestamp,
    appliedStrategyId: nullable(uuid),
    appliedRevision: nullable(revision),
    kind,
    origin: oneOf('assistant', 'user', 'sweep'),
    proposalHash: nullable(hash),
    codeChange: nullable(oneOf('added', 'replaced', 'removed')),
    codeDiff: nullable(str),
    codeCheck: nullable(codeCheck),
    sweep: nullable(shape({ id: uuid, index: int(0, 499) })),
  }),
  (p) => {
    const existing = p.strategyId !== null;
    if (
      existing !== (p.baseRevision !== null) ||
      existing !== (p.baseDefinitionHash !== null) ||
      existing !== (p.before !== null) ||
      existing !== (p.newAgent === null)
    )
      return false;
    const applied = p.status === 'applied';
    if (applied !== (p.appliedStrategyId !== null) || applied !== (p.appliedRevision !== null))
      return false;
    const assistant = p.kind === 'definition';
    if (
      assistant !== (p.origin === 'assistant') ||
      assistant !== (p.proposalHash === null) ||
      (!assistant && !existing)
    )
      return false;
    if ((p.origin === 'sweep') !== (p.sweep !== null)) return false;

    const before = p.before?.schemaVersion === 2 ? p.before.code?.source : undefined;
    const after = p.after.schemaVersion === 2 ? p.after.code?.source : undefined;
    if (p.kind !== 'code') {
      return (
        before === after &&
        p.codeChange === null &&
        p.codeDiff === null &&
        p.codeCheck === null &&
        (assistant || (p.changes.length > 0 && p.changes.length <= 20)) &&
        p.changes.every((c) => c.op !== 'set_code')
      );
    }
    // The code diff appears exactly once, after all rule changes, with both sides accounted for.
    const last = p.changes.at(-1);
    if (last?.op !== 'set_code' || p.changes.slice(0, -1).some((c) => c.op === 'set_code'))
      return false;
    if (p.origin !== 'user' || !p.codeDiff || before === after || p.riskImpact.level !== 'higher')
      return false;
    if (
      (before === undefined) !== (last.before === null) ||
      (after === undefined) !== (last.after === null)
    )
      return false;
    if (after === undefined) return p.codeChange === 'removed' && p.codeCheck === null;
    return (
      p.codeChange === (before === undefined ? 'added' : 'replaced') &&
      p.codeCheck !== null &&
      last.after?.sourceHash === p.codeCheck.sourceHash
    );
  },
);
export type AgentProposal = Parsed<typeof proposal>;
