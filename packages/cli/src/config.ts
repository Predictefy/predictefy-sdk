import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const CONFIG_TEMPLATE = `# Predictefy CLI config
# API keys are never accepted as command-line arguments.
# Create a key in the Predictefy developer portal, then paste it below.
api_key = ""

[trading]
# Trading also requires PREDICTEFY_EXEC_BASE_URL and an env-only venue signing key.
enabled = false
`;

export function configPath(env: NodeJS.ProcessEnv, home: string): string {
  const root = env.PREDICTEFY_HOME?.trim() || join(home, '.predictefy');
  return join(root, 'config.toml');
}

export async function initConfig(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Refuse to replace an existing secret-bearing config.
  await writeFile(path, CONFIG_TEMPLATE, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

export async function showConfig(path: string): Promise<string> {
  const source = await readFile(path, 'utf8');
  // [^\S\r\n] matches every horizontal JS whitespace char (including BOM and NBSP), matching loadApiKey.
  return source.replace(
    /^([^\S\r\n]*api_key[^\S\r\n]*=[^\S\r\n]*)(?:"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^\s#]+)([^\S\r\n]*(?:#[^\r\n]*)?)$/gm,
    '$1"REDACTED"$2',
  );
}

export async function loadApiKey(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | undefined> {
  const fromEnv = env.PREDICTEFY_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  let source: string;
  try {
    source = await readFile(configPath(env, home), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }

  const match = source.match(
    /^[^\S\r\n]*api_key[^\S\r\n]*=[^\S\r\n]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[^\S\r\n]*(?:#[^\r\n]*)?$/m,
  );
  const value = (match?.[1] ?? match?.[2])?.trim();
  return value || undefined;
}

export async function loadTradingEnabled(env: NodeJS.ProcessEnv, home: string): Promise<boolean> {
  let source: string;
  try {
    source = await readFile(configPath(env, home), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }

  let section = '';
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      if (line.startsWith('[[')) {
        section = '';
      } else {
        // Fallback to '' for quoted keys containing ']' that the simple regex cannot match.
        const heading = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
        section = heading ? heading[1]!.trim() : '';
      }
      continue;
    }
    if (section !== 'trading') continue;
    const enabled = /^enabled\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line);
    if (enabled) return enabled[1] === 'true';
  }
  return false;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
