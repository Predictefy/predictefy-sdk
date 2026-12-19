import { PredictefyError } from './errors.js';

/** Track the whole walk because a cycle can span several different cursors. */
export function recordCursor(seen: Set<string>, cursor: string | undefined): void {
  if (cursor === undefined) return;
  if (seen.has(cursor)) {
    throw new PredictefyError({
      status: 0,
      code: 'CURSOR_LOOP',
      message: 'server returned a repeated cursor; aborting iteration',
      retryable: false,
    });
  }
  seen.add(cursor);
}
