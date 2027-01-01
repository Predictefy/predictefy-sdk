import {
  type Guard,
  type Parsed,
  bool,
  count,
  dictionary,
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
  page,
} from './agents-v2-validation.js';

export const conditionId = refine(str, (v) => /^[a-z][a-zA-Z0-9]{0,23}$/.test(v));
export const compare = oneOf('gt', 'gte', 'lt', 'lte');
export const match = oneOf('all', 'any');
const value = int(-1_000_000_000_000, 1_000_000_000_000);
const numeric = { id: conditionId, op: compare, value };
const mover = oneOf('changeMicros', 'absChangeMicros');
export const condition = either(
  shape({
    ...numeric,
    feed: oneOf('spread@1'),
    field: oneOf('spreadMicros', 'midMicros', 'crossVenueMidGapMicros'),
  }),
  shape({ ...numeric, feed: oneOf('mover@1'), field: mover, windowMinutes: oneOf(5, 15, 60) }),
  shape({
    ...numeric,
    feed: oneOf('volume_spike@1'),
    field: oneOf('ratioBps', 'windowVolumeMicros'),
    windowMinutes: oneOf(5, 15),
    baselineWindows: oneOf(12, 24),
  }),
  shape({
    ...numeric,
    feed: oneOf('event_meta@1'),
    field: oneOf('minutesToClose', 'minutesSinceRulesChange'),
  }),
  shape({
    id: conditionId,
    feed: oneOf('event_meta@1'),
    field: oneOf('category'),
    op: oneOf('in'),
    values: refine(
      list(
        refine(text, (v) => v.length <= 64),
        1,
        10,
      ),
      (v) => new Set(v).size === v.length,
    ),
  }),
  shape({
    ...numeric,
    feed: oneOf('core_movers@1'),
    field: either(mover, oneOf('rank')),
    window: oneOf('1h', '24h'),
    direction: oneOf('gainers', 'losers'),
  }),
);

// Use the same numeric bounds for definitions, rule changes and sweep axes.
const basic = {
  edgeCents: int(1, 99),
  sizeContracts: int(1, 100),
  maxAgeMs: int(1000, 60000),
  lossCents: int(0, 1000000),
  exposureCents: int(100, 10000000),
  maxAskCents: int(1, 99),
  minDepthContracts: int(1, 100000),
  debounceMs: int(1000, 3600000),
  halfSpreadCents: int(1, 49),
  inventoryMaxContracts: int(1, 10000),
  minTrades: int(1, 100),
  intervalMinutes: oneOf(1, 5, 15, 60, 1440),
};
const fields = {
  strategy: {
    minEdgeMicros: refine(int(1000, 990000), (v) => v % 1000 === 0),
    minPriceCents: int(1, 99),
    maxPriceCents: int(1, 99),
    cooldownMs: int(1000, 86400000),
  },
  capital: {
    depthFractionBps: int(1, 2500),
    maxCapitalPerMarketCents: int(100, 10000000),
    maxCapitalPerVenueCents: int(100, 10000000),
    reserveCashCents: int(1, 100000000),
  },
  risk: {
    maxDailyLossCents: int(1, 1000000),
    maxDrawdownCents: int(1, 1000000),
    maxOpenOrders: int(1, 200),
    maxOpenPositions: int(1, 200),
    maxOrdersPerMinute: int(1, 60),
  },
  exits: {
    takeProfitCents: int(1, 98),
    stopLossCents: int(1, 98),
    maxHoldMinutes: int(1, 259200),
    exitBeforeCloseMinutes: int(1, 10080),
    exitSlippageCents: int(0, 20),
    reentryCooldownMs: int(1000, 86400000),
  },
  exec: {
    participationCapBps: int(1, 2500),
    maxSlippageCents: int(0, 20),
    maxBookLevels: int(1, 50),
    quoteRefreshMs: int(1000, 3600000),
  },
  safety: {
    maxSpreadCents: int(1, 99),
    maxLegSkewMs: int(100, 30000),
    noEntryBeforeCloseMinutes: int(1, 10080),
    haltAfterGapsPerHour: int(1, 1000),
  },
};
const paths = new Map<string, Guard<number>>();
for (const [key, guard] of Object.entries(basic)) paths.set('/params/' + key, guard);
for (const [category, group] of Object.entries(fields)) {
  for (const [key, guard] of Object.entries(group))
    paths.set('/advanced/' + category + '/' + key, guard);
}
export function fieldGuard(path: string) {
  return paths.get(path);
}
export function axisGuard(path: string) {
  if (path === '/params/maxAgeMs') return undefined;
  if (/^\/advanced\/signals\/conditions\/[a-z][a-zA-Z0-9]{0,23}\/value$/.test(path)) return value;
  return fieldGuard(path);
}
function category<F extends Record<string, Guard<number>>>(group: F) {
  return refine(shape({}, group), (v) => Object.keys(v).length > 0);
}
const advanced = shape(
  {},
  {
    strategy: category(fields.strategy),
    capital: category(fields.capital),
    risk: category(fields.risk),
    exits: category(fields.exits),
    exec: category(fields.exec),
    safety: category(fields.safety),
    signals: shape({
      match,
      conditions: refine(
        list(condition, 1, 8),
        (v) => new Set(v.map((c) => c.id)).size === v.length,
      ),
    }),
  },
);

const strings = list(text);
const edge = list(text, 2, 2);
const venues = refine(list(text, 1, 4), (v) => new Set(v).size === v.length);
const market = { venue: text, marketId: text };
const MIN_SERIES_INTERVAL_SECONDS = 60;
const MAX_SERIES_INTERVAL_SECONDS = 2_678_400;
export const target = either(
  shape({ kind: oneOf('cluster'), clusterId: text }),
  shape({ kind: oneOf('outcome'), ...market, outcomeId: text }),
  shape({
    kind: oneOf('series'),
    venue: text,
    seriesId: text,
    intervalSeconds: int(MIN_SERIES_INTERVAL_SECONDS, MAX_SERIES_INTERVAL_SECONDS),
    outcomeRole: oneOf('yes', 'no', 'up', 'down'),
  }),
  shape({ kind: oneOf('watchlist'), markets: list(shape(market), 1, 25) }),
);
const port = oneOf(
  'BookPair',
  'BookSet',
  'Book',
  'TradeWindow',
  'CostedEdge',
  'QuotePlan',
  'Digest',
  'Signal',
);
const node = { id: text, adapter: text };
const nodes = list(
  either(
    shape({ ...node, type: oneOf('Data'), out: port }),
    shape({ ...node, type: oneOf('Model'), in: port, out: port }),
    shape({ ...node, type: oneOf('Strategy'), in: port, out: oneOf('Signal') }),
    shape({ id: text, type: oneOf('Order'), in: oneOf('Signal'), mode }),
  ),
  1,
  16,
);
const graph = {
  nodes,
  edges: list(edge, 0, 32),
  venues,
  targets: list(target, 1, 8),
  permissionRefs: list(text, 0, 0),
};
export const definition = either(
  shape({
    ...graph,
    schemaVersion: oneOf(1),
    template: refine(text, (v) => v.endsWith('@1')),
    params: dictionary(either(int(), str)),
  }),
  shape(
    {
      ...graph,
      schemaVersion: oneOf(2),
      template: refine(text, (v) => v.endsWith('@2')),
      params: dictionary(int()),
      advanced,
    },
    { code: shape({ language, source }) },
  ),
);

const validation = shape({
  status: oneOf('valid'),
  validatorVersion: text,
  registryVersion: text,
  warnings: list(
    shape({ code: text, path: str, message: str, severity: oneOf('warning', 'error') }),
  ),
});
export const savedRevision = refine(
  shape({
    strategyId: uuid,
    revision,
    parentRevision: nullable(revision),
    definitionHash: hash,
    source: oneOf('template_seed', 'fork', 'manual', 'assistant', 'restore', 'migration'),
    proposalId: nullable(uuid),
    message: nullable(str),
    createdAt: timestamp,
    schemaVersion: oneOf(1, 2),
    definition,
    validation,
    createdBy: oneOf('predictefy', 'me', 'member'),
  }),
  (v) => v.definition.schemaVersion === v.schemaVersion,
);

export const access = oneOf('viewer', 'editor');
const sharing = {
  share: shape({ orgId: uuid, access, sharedAt: timestamp, updatedAt: timestamp }),
  access: shape({
    relation: oneOf('owner', 'shared'),
    orgRole: nullable(oneOf('viewer', 'editor', 'admin', 'owner')),
    canEdit: bool,
    canFork: bool,
    canShare: bool,
    canOperate: bool,
  }),
};
const summary = {
  id: uuid,
  name: text,
  description: str,
  templateKey: text,
  type: oneOf('scanner', 'alert', 'maker', 'research', 'directional'),
  venues,
  mode,
  headRevision: revision,
  starCount: count,
  forkCount: count,
  createdAt: timestamp,
  updatedAt: timestamp,
  slug: nullable(text),
  kind: oneOf('template', 'user'),
  visibility: oneOf('public', 'private'),
  starred: bool,
  owner: either(
    shape({ kind: oneOf('me', 'predictefy') }),
    shape({ kind: oneOf('org'), orgId: uuid }),
  ),
  orgId: nullable(uuid),
  forkedFrom: nullable(shape({ strategyId: uuid, revision, name: nullable(str) })),
};
const docs = shape({
  sections: list(shape({ id: text, title: str, body: str })),
  faqs: list(shape({ question: str, answer: str })),
  relatedSlugs: strings,
  author: shape({ name: text }),
  changelog: list(shape({ revision, date: text, summary: str })),
});
export const strategy = shape(
  {
    ...summary,
    head: savedRevision,
    requirements: strings,
    allowedModes: list(mode),
    docs: nullable(docs),
  },
  sharing,
);
export const strategies = shape({ strategies: list(shape(summary, sharing), 0, 100), page });
export type AgentV2Strategy = Parsed<typeof strategy>;

const plan = shape({
  maxStrategies: count,
  maxActiveRuns: count,
  maxRunningBacktests: count,
  maxQueuedBacktests: count,
  maxHistoryDays: count,
});
const parameter = shape(
  {
    key: text,
    label: text,
    unit: oneOf('cents', 'contracts', 'ms', 'minutes', 'count', 'seconds'),
    category: oneOf('strategy', 'capital', 'risk', 'signals', 'exits', 'exec', 'safety'),
    tier: oneOf('basic', 'advanced'),
    default: int(),
  },
  { min: int(), max: int(), enum: list(int()) },
);
const advancedField = shape({
  path: text,
  label: text,
  unit: str,
  min: int(),
  max: int(),
  default: oneOf(null),
  sweepable: bool,
});
const v2 = shape({
  schemaVersion: oneOf(2),
  templates: list(
    shape({ key: text, family: text, categories: dictionary(list(advancedField)), feeds: strings }),
  ),
  code: shape({
    language,
    maxSourceBytes: oneOf(8192),
    inputs: dictionary(strings),
    functions: strings,
  }),
  marketCategories: strings,
  limits: shape({
    maxConditions: oneOf(8),
    maxSignalInstruments: oneOf(50),
    sweep: shape({
      maxAxes: oneOf(4),
      maxValuesPerAxis: oneOf(20),
      maxCombinations: oneOf(500),
      maxWorkUnits: int(1),
    }),
    sweepByPlan: dictionary(
      shape({ maxCombinations: int(1, 500), maxRunning: count, maxQueued: count }),
    ),
  }),
});
export const schema = shape(
  {
    schemaVersion: oneOf(1),
    registryVersion: text,
    nodes: list(shape({ type: text, adapter: text, in: nullable(port), out: nullable(port) })),
    templates: list(
      shape({
        key: text,
        slug: text,
        allowedModes: list(mode),
        topology: shape({ nodes: strings, edges: list(edge) }),
        params: list(parameter),
      }),
    ),
    venues: list(
      shape({
        slug: text,
        capabilities: strings,
        feeEvidence: oneOf('verified', 'estimated', 'unverified'),
      }),
    ),
    limits: shape({
      maxTargets: oneOf(8),
      maxRevisionsPerStrategy: oneOf(500),
      byPlan: shape({ free: plan, advanced: plan, pro: plan, enterprise: plan }),
    }),
  },
  { v2 },
);
export type AgentV2Schema = Parsed<typeof schema>;
