// Pure identity selection, also compiled into the standalone SDK from this source.
export type PolymarketProtocolVersion = 'v1' | 'v2';
export type PolymarketProtocolRejectionReason =
  | 'missing_version_with_positions'
  | 'unsupported_version'
  | 'malformed_json'
  | 'invalid_outcomes'
  | 'invalid_ids'
  | 'unmatched_outcomes'
  | 'duplicate_binding'
  | 'v2_data_disabled'
  | 'v2_invalid_identity'
  | 'v1_to_v2'
  | 'catalog_evidence_missing';
export type PolymarketIdentity =
  | {
      ok: true;
      version: PolymarketProtocolVersion;
      ids: string[];
      labels: string[];
      legacyVersion: boolean;
    }
  | { ok: false; reason: PolymarketProtocolRejectionReason };

export function isPolymarketProtocolRejection(reason: string): boolean {
  return (
    reason === 'v1_to_v2' ||
    reason === 'v2_data_disabled' ||
    reason === 'v2_invalid_identity' ||
    reason === 'unsupported_version' ||
    reason === 'missing_version_with_positions'
  );
}

export function selectPolymarketProtocolVersion(raw: {
  version?: unknown;
  positionIds?: unknown;
}):
  | { ok: true; version: PolymarketProtocolVersion; legacyVersion: boolean }
  | { ok: false; reason: PolymarketProtocolRejectionReason } {
  const legacyVersion = raw.version === undefined && raw.positionIds === undefined;
  if (raw.version === undefined && !legacyVersion)
    return { ok: false, reason: 'missing_version_with_positions' };
  const version = legacyVersion ? 'v1' : raw.version;
  if (version !== 'v1' && version !== 'v2') return { ok: false, reason: 'unsupported_version' };
  return { ok: true, version, legacyVersion };
}

export function selectPolymarketIdentity(raw: {
  version?: unknown;
  positionIds?: unknown;
  clobTokenIds?: unknown;
  outcomes?: unknown;
}): PolymarketIdentity {
  const protocol = selectPolymarketProtocolVersion(raw);
  if (!protocol.ok) return protocol;
  const { version, legacyVersion } = protocol;
  let labels: unknown;
  let ids: unknown;
  try {
    labels = typeof raw.outcomes === 'string' ? JSON.parse(raw.outcomes) : raw.outcomes;
    const field = version === 'v1' ? raw.clobTokenIds : raw.positionIds;
    ids = typeof field === 'string' ? JSON.parse(field) : field;
  } catch {
    return { ok: false, reason: 'malformed_json' };
  }
  if (
    !Array.isArray(labels) ||
    labels.length === 0 ||
    !Array.from(labels).every(
      (label): label is string => typeof label === 'string' && label.trim().length > 0,
    )
  )
    return { ok: false, reason: 'invalid_outcomes' };
  // Array.from turns sparse holes into undefined, which every() would otherwise skip.
  // Retain the established v1 trimming behavior, without ever coercing a number.
  if (
    !Array.isArray(ids) ||
    !Array.from(ids).every((id): id is string => typeof id === 'string' && /^\d+$/.test(id.trim()))
  )
    return { ok: false, reason: 'invalid_ids' };
  if (ids.length !== labels.length) return { ok: false, reason: 'unmatched_outcomes' };
  const selected = ids.map((id: string) => id.trim());
  if (
    new Set(labels.map((label: string) => label.trim().toLowerCase())).size !== labels.length ||
    new Set(selected.map((id) => id.replace(/^0+(?=\d)/, ''))).size !== selected.length
  )
    return { ok: false, reason: 'duplicate_binding' };
  return { ok: true, version, ids: selected, labels, legacyVersion };
}
