// Low-level lexical and delimiter scanning helpers for config secret redaction.
// Unicode separators can be inside a quoted value. Splitting there leaks its suffix.
const LINE_BREAK = /\r\n|[\n\r]/g;

/** Parses a TOML dotted key (bare, "basic", or 'literal' parts) into decoded segments, so
 *  `"trading"."enabled"` and `trading.enabled` compare equal. Undefined when it is not a key. */
export function parseKeyPath(
  text: string,
  forRedaction = false,
): { path: string[]; rest: string } | undefined {
  const path: string[] = [];
  let rest = text.trimStart();
  for (;;) {
    const match = /^(?:([A-Za-z0-9_-]+)|("(?:\\.|[^"\\])*")|'([^']*)')/.exec(rest);
    if (!match) return undefined;
    let segment = match[1] ?? match[3];
    if (segment === undefined) {
      try {
        // Redact long TOML escapes for ASCII names too. Keep trading opt-in strict.
        const quoted = forRedaction
          ? match[2]!.replace(/\\U0000([\da-fA-F]{4})/g, '\\u$1')
          : match[2]!;
        segment = JSON.parse(quoted) as string;
      } catch {
        return undefined;
      }
    }
    path.push(segment);
    rest = rest.slice(match[0].length).trimStart();
    if (!rest.startsWith('.')) return { path, rest };
    rest = rest.slice(1).trimStart();
  }
}

export function parseSectionHeader(trimmed: string): string[] | undefined {
  if (!trimmed.startsWith('[')) return undefined;
  const arrayTable = trimmed.startsWith('[[');
  const close = arrayTable ? ']]' : ']';
  const parsed = parseKeyPath(trimmed.slice(close.length), true);
  if (!parsed?.rest.startsWith(close)) return undefined;
  if (!/^\s*(?:#.*)?$/.test(parsed.rest.slice(close.length))) return undefined;
  return parsed.path;
}

export function leadingIndent(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') count += 1;
    else break;
  }
  return count;
}

export function skipIndentedBlock(source: string, from: number, baseIndent: number): number {
  let pos = from;
  while (pos < source.length) {
    const [end, next] = lineEnd(source, pos);
    const line = source.slice(pos, end);
    if (line.trim() === '') {
      pos = next;
      continue;
    }
    if (leadingIndent(line) <= baseIndent) break;
    pos = next;
  }
  return pos;
}

/** Advances past one inline value inside `{ ... }`, including multi-line values. Returns -1 to
 *  fail closed on malformed or unclosed values so no secret suffix can leak. */
export function skipInlineValue(
  source: string,
  from: number,
  curEnd: number,
  separator: '=' | ':',
): number {
  let valStart = from;
  const startsWithComment =
    valStart < source.length &&
    source[valStart] === '#' &&
    (separator === '=' ||
      valStart === 0 ||
      source[valStart - 1] === ' ' ||
      source[valStart - 1] === '\t' ||
      source[valStart - 1] === '\r' ||
      source[valStart - 1] === '\n');
  if (valStart >= curEnd || startsWithComment) {
    while (valStart < source.length) {
      const ch = source[valStart]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        valStart += 1;
        continue;
      }
      if (ch === '#') {
        const [, nextLine] = lineEnd(source, valStart);
        valStart = nextLine;
        continue;
      }
      break;
    }
    if (valStart >= source.length) return source.length;
    if (',}]'.includes(source[valStart]!)) return valStart;
  }

  const ch = source[valStart]!;
  let close = -1;
  if (source.startsWith('"""', valStart) || source.startsWith("'''", valStart)) {
    close = closeMultiline(source, valStart + 3, source.slice(valStart, valStart + 3));
  } else if (ch === '"' || ch === "'") {
    close = closeQuotedString(source, valStart, ch, separator === ':');
  } else if (ch === '{' || ch === '[') {
    close = closeBalancedStructure(source, valStart);
  } else if (separator === ':') {
    return skipYamlFlowPlainScalar(source, valStart);
  } else {
    const [valEnd] = lineEnd(source, valStart);
    let i = valStart;
    while (i < valEnd) {
      const c = source[i]!;
      if (c === '"' || c === "'") return -1;
      if (c === ',' || c === '}' || c === ']' || c === '#') {
        let stop = i;
        while (stop > valStart && (source[stop - 1] === ' ' || source[stop - 1] === '\t')) {
          stop -= 1;
        }
        return stop;
      }
      i += 1;
    }
    return i;
  }

  if (close < 0) return -1;
  const [closeEnd] = lineEnd(source, close);
  let next = close;
  while (next < closeEnd && (source[next] === ' ' || source[next] === '\t')) next += 1;
  if (next < closeEnd && !',}]#'.includes(source[next]!)) return -1;
  if (next < closeEnd && source[next] === '#' && separator === ':' && next === close) return -1;
  return close;
}

function trimTrailingInlineSpace(source: string, valStart: number, end: number): number {
  let stop = end;
  while (stop > valStart) {
    const prev = source[stop - 1]!;
    if (prev === ' ' || prev === '\t' || prev === '\r' || prev === '\n') {
      stop -= 1;
    } else {
      break;
    }
  }
  return stop;
}

/** Scans a YAML plain scalar inside a flow map across lines until `,`, `}`, or `]`.
 *  Returns -1 to fail closed on embedded quotes, nested openings, or unclosed flow maps. */
function skipYamlFlowPlainScalar(source: string, valStart: number): number {
  let i = valStart;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === '{' || c === '[') return -1;
    if (c === ',' || c === '}' || c === ']') {
      return trimTrailingInlineSpace(source, valStart, i);
    }
    if (c === '#') {
      const prev = i > 0 ? source[i - 1] : '';
      if (prev === ' ' || prev === '\t' || prev === '\r' || prev === '\n') {
        let after = lineEnd(source, i)[1];
        while (after < source.length) {
          const ac = source[after]!;
          if (ac === ' ' || ac === '\t' || ac === '\r' || ac === '\n') {
            after += 1;
            continue;
          }
          if (ac === '#') {
            after = lineEnd(source, after)[1];
            continue;
          }
          break;
        }
        if (after < source.length && ',}]'.includes(source[after]!)) {
          return trimTrailingInlineSpace(source, valStart, i);
        }
        if (after >= source.length) return -1;
        i = after;
        continue;
      }
    }
    i += 1;
  }
  return -1;
}

/** Finds the index just past a quoted string across lines, returning -1 if unclosed. */
export function closeQuotedString(
  source: string,
  from: number,
  quote: '"' | "'",
  yamlSingleEscape = false,
): number {
  for (let i = from + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote === '"' && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) {
      if (quote === "'" && yamlSingleEscape && source[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i + 1;
    }
  }
  return -1;
}

/** Finds the index just past a single-line quote, failing closed (-1) on newlines or EOF. */
export function closeSingleLineQuote(text: string, from: number, quote: '"' | "'"): number {
  for (let i = from + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === '"' && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === quote) return i + 1;
  }
  return -1;
}

/** Finds the index just past a balanced `{...}` or `[...]` block across lines, respecting
 *  basic, literal, and multi-line strings as well as `#` comments. Returns -1 if unclosed. */
export function closeBalancedStructure(source: string, from: number): number {
  const stack: ('{' | '[')[] = [];
  let i = from;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '#') {
      const [, nextLine] = lineEnd(source, i);
      i = nextLine;
      continue;
    }
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      const close = closeMultiline(source, i + 3, source.slice(i, i + 3));
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const close = closeSingleLineQuote(source, i, ch);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.pop() !== expected) return -1;
      i += 1;
      if (stack.length === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Returns [index of the line terminator, index of the next line] for the line at `pos`. */
export function lineEnd(source: string, pos: number): [number, number] {
  LINE_BREAK.lastIndex = pos;
  const match = LINE_BREAK.exec(source);
  return match ? [match.index, match.index + match[0].length] : [source.length, source.length];
}

/** Index just past the closing delimiter, or -1 when the string never closes. In a basic
 *  string a backslash escapes the next char, so `\"""` does not close it. */
export function closeMultiline(source: string, from: number, delimiter: string): number {
  if (delimiter === "'''") {
    const index = source.indexOf(delimiter, from);
    return index < 0 ? -1 : index + 3;
  }
  for (let index = from; index < source.length; index += 1) {
    if (source[index] === '\\') index += 1;
    else if (source.startsWith(delimiter, index)) return index + 3;
  }
  return -1;
}
