import {
  closeBalancedStructure,
  closeMultiline,
  closeQuotedString,
  closeSingleLineQuote,
  leadingIndent,
  lineEnd,
  parseKeyPath,
  parseSectionHeader,
  skipIndentedBlock,
  skipInlineValue,
} from './config-redact-scan.js';
import {
  isConfigSecretContainer,
  isConfigSecretField,
  isScalarOnlySecretField,
  redactConfigValue,
  redactSecretTokens,
} from './config-redact-values.js';

export { parseKeyPath } from './config-redact-scan.js';
export {
  isConfigSecretContainer,
  isConfigSecretField,
  redactConfigValue,
  redactSecretTokens,
} from './config-redact-values.js';

const API_KEY_LINE = /^[^\S\r\n\u2028\u2029]*["']?api_key["']?[^\S\r\n]*=[^\S\r\n]*/m;

// A closed string, or a bare token with no quote in it (so `"a#b` is never split at `#`),
// followed only by a real comment. YAML inline comments require preceding whitespace (` #`).
const CLOSED_VALUE = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s#"']+)(\s*(?:#.*)?)$/;
const CLOSED_COLON_VALUE =
  /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^\s#,"'{}[\]][^\s,"'{}[\]]*(?:[ \t]+(?!#)[^\s,"'{}[\]]+)*)(,?(?:[ \t]+#.*|[ \t]*))$/;
const TRAILING_EQ_COMMENT = /^(\s*(?:#.*)?)$/;
const TRAILING_COLON_COMMENT = /^(,?(?:[ \t]+#.*|[ \t]*))$/;
const YAML_BLOCK_SCALAR = /^[|>][+-]?\d*(?:\s*(?:#.*))?$/;

/** Redacts every secret in a raw config file across JSON, TOML, YAML, .env, and arbitrary text.
 *  Fails closed on unclosed quotes, unterminated multi-line values, and broken structures. */
export function redactConfigText(source: string): string {
  const jsonRedacted = tryRedactJsonConfig(source);
  if (jsonRedacted !== undefined) return jsonRedacted;
  return redactSecretTokens(redactTextConfig(source));
}

function tryRedactJsonConfig(source: string): string | undefined {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? source.slice(1) : source;
  const trimmed = body.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const trailingEol = source.endsWith('\r\n') ? '\r\n' : source.endsWith('\n') ? '\n' : '';
  return `${bom}${JSON.stringify(redactConfigValue(parsed), null, 2)}${trailingEol}`;
}

interface MatchedAssignment {
  prefix: string;
  separator: '=' | ':';
  sensitive: boolean;
  keyIndent: number;
}

function matchAssignment(line: string, inSecretSection: boolean): MatchedAssignment | undefined {
  const trimmedStart = line.trimStart();
  if (!trimmedStart || trimmedStart.startsWith('#') || trimmedStart.startsWith('//')) {
    return undefined;
  }

  // Strip optional shell `export ` or YAML list marker `- ` before parsing the key path.
  let scan = line;
  let keyOffset = 0;
  const exportMatch = /^([^\S\r\n]*export[ \t]+)/.exec(line);
  if (exportMatch) {
    keyOffset = exportMatch[1]!.length;
    scan = line.slice(keyOffset);
  } else {
    const yamlListMatch = /^([^\S\r\n]*-[ \t]+)/.exec(line);
    if (yamlListMatch) {
      keyOffset = yamlListMatch[1]!.length;
      scan = line.slice(keyOffset);
    }
  }
  const keyIndent = keyOffset + leadingIndent(scan);

  const parsed = parseKeyPath(scan, true);
  if (parsed) {
    const last = parsed.path.at(-1)!;
    const baseSensitive =
      inSecretSection ||
      isConfigSecretField(last) ||
      isConfigSecretContainer(last) ||
      parsed.path.slice(0, -1).some(isConfigSecretContainer);
    const scalarOnly = !baseSensitive && isScalarOnlySecretField(last);

    if (parsed.rest.startsWith('=')) {
      const trimmedVal = parsed.rest.slice(1).trimStart();
      const prefixLen = line.length - trimmedVal.length;
      const sensitive = baseSensitive || (scalarOnly && !trimmedVal.startsWith('{'));
      return { prefix: line.slice(0, prefixLen), separator: '=', sensitive, keyIndent };
    }
    if (parsed.rest.startsWith(':')) {
      const afterColon = parsed.rest.slice(1);
      const isQuotedKey = scan.trimStart().startsWith('"') || scan.trimStart().startsWith("'");
      // For unquoted keys, require whitespace or EOL after `:` so URLs (`https://...`) do not match.
      if (isQuotedKey || afterColon === '' || /^[ \t]/.test(afterColon)) {
        const trimmedVal = afterColon.trimStart();
        const prefixLen = line.length - trimmedVal.length;
        const isStructuredYaml =
          trimmedVal === '' || trimmedVal.startsWith('#') || trimmedVal.startsWith('{');
        const sensitive = baseSensitive || (scalarOnly && !isStructuredYaml);
        return { prefix: line.slice(0, prefixLen), separator: ':', sensitive, keyIndent };
      }
    }
  }

  // Retain malformed-key coverage for `api_key`, including after a JS line separator.
  const direct = API_KEY_LINE.exec(line);
  if (direct) {
    return {
      prefix: line.slice(0, direct.index + direct[0].length),
      separator: '=',
      sensitive: true,
      keyIndent: leadingIndent(line),
    };
  }
  return undefined;
}

function redactTextConfig(source: string): string {
  let out = '';
  let pos = 0;
  let inSecretSection = false;
  let yamlSecretIndent = -1;
  const containerStack: ('{' | '[')[] = [];

  while (pos < source.length) {
    const [end, next] = lineEnd(source, pos);
    const line = source.slice(pos, end);
    const eol = source.slice(end, next);
    const trimmed = line.trim();

    if (yamlSecretIndent >= 0) {
      if (!trimmed || trimmed.startsWith('#')) {
        out += line + eol;
        pos = next;
        continue;
      }
      const indent = leadingIndent(line);
      const isSameLevelList = indent === yamlSecretIndent && /^-(?:[ \t]|$)/.test(trimmed);
      if (indent > yamlSecretIndent || isSameLevelList) {
        const handled = redactYamlSecretChild(source, pos, next, line, eol, indent);
        out += handled.text;
        pos = handled.nextPos;
        if (handled.stopFile) return out;
        continue;
      }
      yamlSecretIndent = -1;
    }

    if (containerStack.length === 0 && trimmed.startsWith('[')) {
      const sectionPath = parseSectionHeader(trimmed);
      if (sectionPath) {
        inSecretSection = sectionPath.some(isConfigSecretContainer);
        out += line + eol;
        pos = next;
        continue;
      }
    }

    const parsedInsideBrace =
      containerStack.at(-1) === '{' && !/[\u2028\u2029]/.test(line)
        ? parseKeyPath(line, true)
        : undefined;
    const deferToInline =
      parsedInsideBrace !== undefined &&
      (parsedInsideBrace.rest.startsWith('=') || parsedInsideBrace.rest.startsWith(':'));
    const matched = deferToInline ? undefined : matchAssignment(line, inSecretSection);
    if (matched?.sensitive) {
      const value = line.slice(matched.prefix.length);
      const result = redactAssignedValue(
        source,
        pos,
        next,
        line,
        eol,
        matched.prefix,
        value,
        matched.separator,
        matched.keyIndent,
      );
      out += result.text;
      pos = result.nextPos;
      if (result.enterYamlBlockIndent !== undefined) {
        yamlSecretIndent = result.enterYamlBlockIndent;
      }
      if (result.stopFile) return out;
      continue;
    }

    // Redact embedded assignments inside non-sensitive multi-line strings in an isolated pass
    // so literal braces or brackets in prose cannot corrupt outer section or inline tracking.
    if (matched && matched.separator === '=') {
      const value = line.slice(matched.prefix.length);
      const delim = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : '';
      if (delim) {
        const openEnd = pos + matched.prefix.length + 3;
        const close = closeMultiline(source, openEnd, delim);
        if (close >= 0) {
          const [closeEnd, closeNext] = lineEnd(source, close);
          const body = source.slice(openEnd, close - 3);
          const afterDelim = source.slice(close, closeEnd);
          const safeAfter = /^\s*(?:#.*)?$/.test(afterDelim)
            ? afterDelim
            : redactTextConfig(afterDelim);
          out +=
            source.slice(pos, openEnd) +
            redactTextConfig(body) +
            delim +
            safeAfter +
            source.slice(closeEnd, closeNext);
          pos = closeNext;
          continue;
        }
      }
    }

    if (/[\u2028\u2029]/.test(line)) {
      const split = redactSplitSeparators(line, inSecretSection, containerStack);
      out += split.text + eol;
      if (split.stopFile) return out;
      pos = next;
    } else {
      const inline = redactInlineStructures(
        source,
        pos,
        end,
        next,
        containerStack,
        inSecretSection,
      );
      out += inline.text;
      pos = inline.nextPos;
      if (inline.stopFile) return out;
    }
  }

  return out;
}

function redactYamlSecretChild(
  source: string,
  pos: number,
  next: number,
  line: string,
  eol: string,
  indent: number,
): AssignedRedactionResult {
  const matched = matchAssignment(line, true);
  if (matched && matched.separator === ':') {
    const value = line.slice(matched.prefix.length);
    if (!value || value.startsWith('#')) {
      return { text: line + eol, nextPos: next };
    }
    return redactAssignedValue(source, pos, next, line, eol, matched.prefix, value, ':', indent);
  }

  const listPrefix = /^([^\S\r\n]*-[ \t]+)/.exec(line);
  if (listPrefix) {
    const value = line.slice(listPrefix[1]!.length);
    if (!value || value.startsWith('#')) {
      return { text: line + eol, nextPos: next };
    }
    return redactAssignedValue(source, pos, next, line, eol, listPrefix[1]!, value, ':', indent);
  }

  const leadSpace = line.slice(0, indent);
  return { text: `${leadSpace}"REDACTED"${eol}`, nextPos: next };
}

interface AssignedRedactionResult {
  text: string;
  nextPos: number;
  stopFile?: boolean;
  enterYamlBlockIndent?: number;
}

function redactAssignedValue(
  source: string,
  pos: number,
  next: number,
  line: string,
  eol: string,
  prefix: string,
  value: string,
  separator: '=' | ':',
  keyIndent: number,
): AssignedRedactionResult {
  const delimiter = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : '';
  if (delimiter) {
    const close = closeMultiline(source, pos + prefix.length + 3, delimiter);
    if (close < 0) {
      return { text: `${prefix}"REDACTED"${eol}`, nextPos: source.length, stopFile: true };
    }
    // Drop the rest of the closing line too, because extra quotes there still belong to the value.
    const [closeEnd, closeNext] = lineEnd(source, close);
    return { text: `${prefix}"REDACTED"${source.slice(closeEnd, closeNext)}`, nextPos: closeNext };
  }

  if (separator === ':') {
    if (!value || value.startsWith('#')) {
      return { text: line + eol, nextPos: next, enterYamlBlockIndent: keyIndent };
    }
    if (YAML_BLOCK_SCALAR.test(value)) {
      const nextPos = skipIndentedBlock(source, next, keyIndent);
      return { text: `${prefix}"REDACTED"${eol}`, nextPos };
    }
  }

  if (value.startsWith('{') || value.startsWith('[')) {
    const close = closeBalancedStructure(source, pos + prefix.length);
    if (close < 0) {
      return { text: `${prefix}"REDACTED"${eol}`, nextPos: source.length, stopFile: true };
    }
    const [closeEnd, closeNext] = lineEnd(source, close);
    const trailing = source.slice(close, closeEnd);
    const trailingPattern = separator === ':' ? TRAILING_COLON_COMMENT : TRAILING_EQ_COMMENT;
    const kept = trailingPattern.exec(trailing)?.[1] ?? '';
    return {
      text: `${prefix}"REDACTED"${kept}${source.slice(closeEnd, closeNext)}`,
      nextPos: closeNext,
    };
  }

  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value[0] as '"' | "'";
    const close = closeQuotedString(source, pos + prefix.length, quote, separator === ':');
    if (close < 0) {
      return { text: `${prefix}"REDACTED"${eol}`, nextPos: source.length, stopFile: true };
    }
    const [closeEnd, closeNext] = lineEnd(source, close);
    const trailing = source.slice(close, closeEnd);
    const trailingPattern = separator === ':' ? TRAILING_COLON_COMMENT : TRAILING_EQ_COMMENT;
    const kept = trailingPattern.exec(trailing)?.[1];
    if (kept === undefined) {
      if (close > pos + line.length || /["']/.test(trailing)) {
        return { text: `${prefix}"REDACTED"${eol}`, nextPos: source.length, stopFile: true };
      }
      return { text: `${prefix}"REDACTED"${eol}`, nextPos: next };
    }
    return {
      text: `${prefix}"REDACTED"${kept}${source.slice(closeEnd, closeNext)}`,
      nextPos: closeNext,
    };
  }

  const pattern = separator === ':' ? CLOSED_COLON_VALUE : CLOSED_VALUE;
  const kept = pattern.exec(value)?.[1] ?? '';
  return { text: `${prefix}"REDACTED"${kept}${eol}`, nextPos: next };
}

function redactSplitSeparators(
  line: string,
  inSecretSection: boolean,
  containerStack: ('{' | '[')[],
): { text: string; stopFile?: boolean } {
  const parts = line.split(/(\u2028|\u2029)/);
  let out = '';
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (index % 2 === 1) {
      out += part;
      continue;
    }
    const matched = matchAssignment(part, inSecretSection);
    if (matched?.sensitive) {
      const value = part.slice(matched.prefix.length);
      const pattern = matched.separator === ':' ? CLOSED_COLON_VALUE : CLOSED_VALUE;
      const kept = pattern.exec(value)?.[1] ?? '';
      out += `${matched.prefix}"REDACTED"${kept}`;
      continue;
    }
    const inline = redactInlineStructures(
      part,
      0,
      part.length,
      part.length,
      containerStack,
      inSecretSection,
    );
    out += inline.text;
    if (inline.stopFile) return { text: out, stopFile: true };
  }
  return { text: out };
}

/** Walks inline `{ ... }` tables and `[ ... ]` arrays (TOML inline tables, YAML flow maps,
 *  and malformed JSON lines), redacting every nested sensitive key across single or multiple lines. */
function redactInlineStructures(
  source: string,
  pos: number,
  end: number,
  next: number,
  stack: ('{' | '[')[],
  inSecretSection = false,
): AssignedRedactionResult {
  const firstLine = source.slice(pos, end);
  if (stack.length === 0 && !firstLine.includes('{') && !firstLine.includes('[')) {
    return { text: source.slice(pos, next), nextPos: next };
  }

  let out = '';
  let abs = pos;
  let curEnd = end;
  let curNext = next;
  let expectKey = stack.at(-1) === '{';

  while (abs < curEnd) {
    const ch = source[abs]!;

    // Inline comment outside strings ends processing for the rest of this line.
    if (ch === '#') {
      out += source.slice(abs, curNext);
      return { text: out, nextPos: curNext };
    }

    if (ch === ' ' || ch === '\t') {
      out += ch;
      abs += 1;
      continue;
    }

    if (expectKey && stack.at(-1) === '{' && ch !== '}') {
      const lineRest = source.slice(abs, curEnd);
      const parsed = parseKeyPath(lineRest, true);
      if (parsed && (parsed.rest.startsWith('=') || parsed.rest.startsWith(':'))) {
        const separator = parsed.rest[0] as '=' | ':';
        const trimmedVal = parsed.rest.slice(1).trimStart();
        const keyAndSepLen = lineRest.length - trimmedVal.length;
        const last = parsed.path.at(-1)!;
        const sensitive =
          inSecretSection ||
          isConfigSecretField(last) ||
          isConfigSecretContainer(last) ||
          parsed.path.slice(0, -1).some(isConfigSecretContainer) ||
          (isScalarOnlySecretField(last) && !trimmedVal.startsWith('{'));

        out += source.slice(abs, abs + keyAndSepLen);
        abs += keyAndSepLen;
        expectKey = false;

        if (sensitive) {
          out += '"REDACTED"';
          const skipped = skipInlineValue(source, abs, curEnd, separator);
          if (skipped < 0) {
            return {
              text: out + source.slice(curEnd, curNext),
              nextPos: source.length,
              stopFile: true,
            };
          }
          abs = skipped;
          if (abs > curEnd) [curEnd, curNext] = lineEnd(source, abs);
        }
        continue;
      }
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch);
      expectKey = ch === '{';
      out += ch;
      abs += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.at(-1) === expected) stack.pop();
      expectKey = false;
      out += ch;
      abs += 1;
      continue;
    }
    if (ch === ',') {
      expectKey = stack.at(-1) === '{';
      out += ch;
      abs += 1;
      continue;
    }

    if (source.startsWith('"""', abs) || source.startsWith("'''", abs)) {
      const delim = source.slice(abs, abs + 3);
      const close = closeMultiline(source, abs + 3, delim);
      if (close >= 0) {
        out += delim + redactTextConfig(source.slice(abs + 3, close - 3)) + delim;
        abs = close;
        if (abs > curEnd) [curEnd, curNext] = lineEnd(source, abs);
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const endQuote = closeSingleLineQuote(source, abs, ch);
      if (endQuote < 0 || endQuote > curEnd) {
        out += source.slice(abs, curNext);
        return { text: out, nextPos: curNext };
      }
      out += source.slice(abs, endQuote);
      abs = endQuote;
      continue;
    }

    out += ch;
    abs += 1;
  }

  return { text: out + source.slice(curEnd, curNext), nextPos: curNext };
}
