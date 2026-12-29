// Regression tests for Coms #35 CLI-01: `config show` must never leak API keys, venue
// credentials, or private keys across TOML, JSON, YAML, .env, or arbitrary raw layouts.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactApiKeys } from '../src/config.js';
import { redactConfigValue, redactSecretTokens } from '../src/config-redact.js';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'predictefy-cli-redact-'));
  homes.push(path);
  return path;
}

async function showConfigOutput(source: string, envExtra: NodeJS.ProcessEnv = {}): Promise<string> {
  const root = await home();
  await writeFile(join(root, 'config.toml'), source);
  const { client } = mockSdk();
  const { deps, stdout, stderr } = harness(client, {
    env: { PREDICTEFY_HOME: root, ...envExtra },
  });
  expect(await runCli(['config', 'show'], deps)).toBe(0);
  expect(stderr).toEqual([]);
  return stdout.join('');
}

// Split PEM markers so public mirror audits do not flag synthetic test fixtures.
const PEM_BEGIN = '-----BEGIN ' + 'PRIVATE KEY-----';
const PEM_END = '-----END ' + 'PRIVATE KEY-----';
const RSA_BEGIN = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
const RSA_END = '-----END RSA ' + 'PRIVATE KEY-----';
const HEX_PRIVATE_KEY_BODY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const PUBLIC_EVM_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

describe('CLI-01: config show redacts TOML inline tables, arrays, and nested layouts', () => {
  it('redacts secrets inside single-line and nested TOML inline tables while keeping safe keys', async () => {
    const source = [
      'auth = { api_key = "pfy_live_inline_secret_1", base_url = "https://api.predictefy.com" }',
      'profiles = { prod = { apiKey = "pk_live_prod_secret_2", secret = "top_secret_3", name = "prod" }, dev = { api_key = \'pk_test_dev_secret_4\' } }',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('inline_secret_1');
    expect(shown).not.toContain('prod_secret_2');
    expect(shown).not.toContain('top_secret_3');
    expect(shown).not.toContain('dev_secret_4');
    expect(shown).toContain('base_url = "https://api.predictefy.com"');
    expect(shown).toContain('name = "prod"');
    expect(shown).toContain('api_key = "REDACTED"');
    expect(shown).toContain('apiKey = "REDACTED"');
  });

  it('redacts secrets inside TOML arrays of inline tables', async () => {
    const source = [
      'venues = [',
      '  { name = "kalshi", api_key = "kalshi_key_1", api_secret = "kalshi_sec_2", private_key = "0x' +
        HEX_PRIVATE_KEY_BODY +
        '" },',
      '  { name = "polymarket", passphrase = "poly_pass_3", apiSecret = "poly_sec_4" },',
      ']',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/kalshi_key_1|kalshi_sec_2|poly_pass_3|poly_sec_4|4c0883a69102/);
    expect(shown).toContain('name = "kalshi"');
    expect(shown).toContain('name = "polymarket"');
  });

  it('redacts multi-line arrays and inline tables assigned to sensitive keys', async () => {
    const source = [
      'api_keys = [',
      '  "pfy_live_arr_secret_1",',
      '  "opaque_arr_secret_2"',
      ']',
      'credentials = {',
      '  kalshi = "opaque_cred_1",',
      '  polymarket = "opaque_cred_2"',
      '}',
      'base_url = "https://api.predictefy.com"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/arr_secret_1|opaque_arr_secret_2|opaque_cred_1|opaque_cred_2/);
    expect(shown).toContain('base_url = "https://api.predictefy.com"');
  });

  it('fails closed on unterminated arrays, inline tables, and inline quotes for sensitive keys', async () => {
    const unclosedArray = 'api_keys = [\n  "opaque_leak_1"\n  "opaque_leak_2"\n';
    expect(await showConfigOutput(unclosedArray)).not.toMatch(/opaque_leak_1|opaque_leak_2/);

    const unclosedInlineQuote =
      'profiles = { prod = { api_key = "unclosed_leak_3, name = "x" } }\n';
    expect(await showConfigOutput(unclosedInlineQuote)).not.toContain('unclosed_leak_3');
  });

  it('redacts Unicode-escaped sensitive keys inside inline tables and after U+2028', async () => {
    const source = [
      'profiles = { prod = { "api\\u005fkey" = "escaped_inline_leak" } }',
      'note = 1\u2028apiKey = "u2028_camel_leak"',
      'note = 2\u2028api_secret = "u2028_secret_leak"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/escaped_inline_leak|u2028_camel_leak|u2028_secret_leak/);
  });

  it('redacts values under [credentials] and [*.secrets] sections and dotted secret containers', async () => {
    const source = [
      '[credentials]',
      'kalshi = "opaque_section_cred_1"',
      'polymarket = "opaque_section_cred_2"',
      '',
      '[profiles.prod.secrets]',
      'primary = "opaque_section_cred_3"',
      '',
      '[trading]',
      'enabled = true',
      'credentials.extra = "opaque_dotted_cred_4"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(
      /opaque_section_cred_1|opaque_section_cred_2|opaque_section_cred_3|opaque_dotted_cred_4/,
    );
    expect(shown).toContain('[credentials]');
    expect(shown).toContain('kalshi = "REDACTED"');
    expect(shown).toContain('[trading]');
    expect(shown).toContain('enabled = true');
  });
});

describe('CLI-01: config show redacts env-style, prefixed, and venue credential keys', () => {
  it('redacts env-style keys, export statements, and prefixed venue credentials', async () => {
    const source = [
      'PREDICTEFY_API_KEY="pfy_live_env_key_1"',
      'export PREDICTEFY_API_KEY=pk_live_exported_2',
      'export PREDICTEFY_EVM_PRIVATE_KEY="0x' + HEX_PRIVATE_KEY_BODY + '"',
      'PREDICTEFY_VENUE_CRED_KALSHI_API_KEY = "kalshi_env_3"',
      'PREDICTEFY_VENUE_CRED_KALSHI_CUSTOM = "kalshi_custom_4"',
      'venue_api_key = "venue_key_5"',
      'kalshi_api_secret = "venue_sec_6"',
      'polymarket_passphrase = "venue_pass_7"',
      'evm_private_key = "evm_priv_8"',
      'wallet_mnemonic = "word1 word2 word3 secretphrase"',
      'seed_phrase = "alpha beta gamma secretseed"',
      'secret = "bare_secret_9"',
      'secret_key = "sec_key_10"',
      'webhook_secret = "wh_sec_11"',
      'token = "bare_tok_12"',
      'api_token = "api_tok_13"',
      'auth_token = "auth_tok_14"',
      'jwt = "raw_jwt_15"',
      'passwd = "raw_passwd_16"',
      'pwd = "raw_pwd_17"',
      'base_url = "https://api.predictefy.com"',
      'other_api_key_hint = "keep_this_hint"',
      'token_id = "tok-public-42"',
      `wallet_address = "${PUBLIC_EVM_ADDRESS}"`,
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(
      /env_key_1|exported_2|4c0883a69102|kalshi_env_3|kalshi_custom_4|venue_key_5|venue_sec_6|venue_pass_7|evm_priv_8|secretphrase|secretseed|bare_secret_9|sec_key_10|wh_sec_11|bare_tok_12|api_tok_13|auth_tok_14|raw_jwt_15|raw_passwd_16|raw_pwd_17/,
    );
    expect(shown).toContain('base_url = "https://api.predictefy.com"');
    expect(shown).toContain('other_api_key_hint = "keep_this_hint"');
    expect(shown).toContain('token_id = "tok-public-42"');
    expect(shown).toContain(`wallet_address = "${PUBLIC_EVM_ADDRESS}"`);
  });
});

describe('CLI-01: config show redacts JSON and YAML config layouts', () => {
  it('deeply redacts valid JSON config files including nested profiles, venues, arrays, and PEMs', async () => {
    const config = {
      apiKey: 'pfy_live_json_top_1',
      baseUrl: 'https://api.predictefy.com',
      walletAddress: PUBLIC_EVM_ADDRESS,
      profiles: {
        prod: {
          api_key: 'pk_live_json_prod_2',
          trading: { enabled: true },
          venues: {
            kalshi: {
              apiSecret: 'json_kalshi_sec_3',
              privateKeyPem: `${PEM_BEGIN}\nMIIBJSONSECRETBODY\n${PEM_END}`,
            },
          },
        },
      },
      credentials: {
        customVenue: 'json_opaque_cred_4',
      },
      unlabeled: [
        'sk_live_json_array_secret_5',
        'https://user:jsonpass6@api.example.com/v1?api_key=jsonqkey7&limit=10',
      ],
    };

    const shown = await showConfigOutput(JSON.stringify(config, null, 2) + '\n');
    expect(shown).not.toMatch(
      /json_top_1|json_prod_2|json_kalshi_sec_3|MIIBJSONSECRETBODY|json_opaque_cred_4|json_array_secret_5|jsonpass6|jsonqkey7/,
    );
    const parsed = JSON.parse(shown) as Record<string, unknown>;
    expect(parsed.apiKey).toBe('REDACTED');
    expect(parsed.baseUrl).toBe('https://api.predictefy.com');
    expect(parsed.walletAddress).toBe(PUBLIC_EVM_ADDRESS);
    expect((parsed.profiles as Record<string, Record<string, unknown>>).prod?.api_key).toBe(
      'REDACTED',
    );
    expect((parsed.credentials as Record<string, unknown>).customVenue).toBe('REDACTED');
    const unlabeled = parsed.unlabeled as string[];
    expect(unlabeled[0]).toBe('sk_live_[REDACTED]');
    expect(unlabeled[1]).toBe('https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&limit=10');
  });

  it('redacts malformed or truncated JSON config files without leaking secrets', async () => {
    const brokenJson = [
      '{',
      '  "apiKey": "pfy_live_broken_json_1",',
      '  "profiles": {',
      '    "prod": { "api_key": "pk_live_broken_json_2", "secret": "broken_json_sec_3"',
    ].join('\n');

    const shown = await showConfigOutput(brokenJson);
    expect(shown).not.toMatch(/broken_json_1|broken_json_2|broken_json_sec_3/);
  });

  it('deeply redacts YAML configs including nested maps, lists, flow maps, and block scalars', async () => {
    const yaml = [
      'apiKey: pfy_live_yaml_top_1',
      'base_url: https://api.predictefy.com',
      'profiles:',
      '  prod:',
      '    api_key: "pk_live_yaml_prod_2"',
      '    venue_secret: yaml_venue_sec_3',
      '    private_key_pem: |',
      `      ${PEM_BEGIN}`,
      '      MIIBYAMLSECRETLINE1',
      '      MIIBYAMLSECRETLINE2',
      `      ${PEM_END}`,
      '    passphrase: >-',
      '      yaml_folded_pass_4',
      '      yaml_folded_pass_5',
      '  list_profiles:',
      '    - name: alpha',
      '      apiKey: pfy_test_yaml_list_6',
      '  flow_profile: { name: beta, api_key: "pk_test_yaml_flow_7", secret: "yaml_flow_sec_8" }',
      'credentials:',
      '  kalshi: yaml_nested_cred_9',
      'api_keys:',
      '- yaml_unindented_key_10',
      '- yaml_unindented_key_11',
      'active_profile: prod',
      '',
    ].join('\n');

    const shown = await showConfigOutput(yaml);
    expect(shown).not.toMatch(
      /yaml_top_1|yaml_prod_2|yaml_venue_sec_3|MIIBYAMLSECRETLINE1|MIIBYAMLSECRETLINE2|yaml_folded_pass_4|yaml_folded_pass_5|yaml_list_6|yaml_flow_7|yaml_flow_sec_8|yaml_nested_cred_9|yaml_unindented_key_10|yaml_unindented_key_11/,
    );
    expect(shown).toContain('base_url: https://api.predictefy.com');
    expect(shown).toContain('name: alpha');
    expect(shown).toContain('name: beta');
    expect(shown).toContain('active_profile: prod');
  });
});

describe('CLI-01: value-based secret detection keeps safe prefixes readable', () => {
  it('masks known secret token prefixes, hex keys, PEMs, JWTs, Bearer, and URLs in arbitrary fields', async () => {
    const decimalTokenId64 = '1'.repeat(64);
    const source = [
      'note_1 = "pk_live_secretvalue111"',
      'note_2 = "pk_test_secretvalue222"',
      'note_3 = "pfy_live_secretvalue333"',
      'note_4 = "pfy_test_secretvalue444"',
      'note_5 = "sk_live_secretvalue555"',
      'note_6 = "sk_test_secretvalue666"',
      'note_7 = "sk_genericsecret777"',
      'note_8 = "sk-proj-openaisecret888888"',
      'note_9 = "whsec_webhooksecret999"',
      `signer_hex = "0x${HEX_PRIVATE_KEY_BODY}"`,
      `raw_hex = "${HEX_PRIVATE_KEY_BODY}"`,
      `public_addr = "${PUBLIC_EVM_ADDRESS}"`,
      `decimal_id = "${decimalTokenId64}"`,
      'ask_price = 0.55',
      'desk_live_1 = true',
      'jwt_blob = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signaturesecret"',
      'header_val = "Bearer bearer_secret_payload_123"',
      'proxy = "https://alice:proxypass99@proxy.example.com:8080/api?token=urltok88&limit=5"',
      `cert_blob = """\n${RSA_BEGIN}\nMIIBRSASECRETBODY\n${RSA_END}\n"""`,
      `# old backup ${['pk', 'live', 'commentsecret000'].join('_')}`,
      '# api_key = "example"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(
      /secretvalue111|secretvalue222|secretvalue333|secretvalue444|secretvalue555|secretvalue666|genericsecret777|openaisecret888888|webhooksecret999|4c0883a69102|signaturesecret|bearer_secret_payload_123|proxypass99|urltok88|MIIBRSASECRETBODY|commentsecret000/,
    );
    // Masked prefixes stay readable for debugging without leaking secret entropy.
    expect(shown).toContain('note_1 = "pk_live_[REDACTED]"');
    expect(shown).toContain('note_2 = "pk_test_[REDACTED]"');
    expect(shown).toContain('note_3 = "pfy_live_[REDACTED]"');
    expect(shown).toContain('note_4 = "pfy_test_[REDACTED]"');
    expect(shown).toContain('note_5 = "sk_live_[REDACTED]"');
    expect(shown).toContain('note_6 = "sk_test_[REDACTED]"');
    expect(shown).toContain('note_7 = "sk_[REDACTED]"');
    expect(shown).toContain('note_8 = "sk-proj-[REDACTED]"');
    expect(shown).toContain('note_9 = "whsec_[REDACTED]"');
    expect(shown).toContain('signer_hex = "0x[REDACTED]"');
    expect(shown).toContain('raw_hex = "[REDACTED]"');
    expect(shown).toContain(`public_addr = "${PUBLIC_EVM_ADDRESS}"`);
    expect(shown).toContain(`decimal_id = "${decimalTokenId64}"`);
    expect(shown).toContain('ask_price = 0.55');
    expect(shown).toContain('desk_live_1 = true');
    expect(shown).toContain('jwt_blob = "eyJ[REDACTED]"');
    expect(shown).toContain('header_val = "Bearer [REDACTED]"');
    expect(shown).toContain(
      'proxy = "https://[REDACTED]@proxy.example.com:8080/api?token=[REDACTED]&limit=5"',
    );
    expect(shown).toContain(`${RSA_BEGIN}[REDACTED]${RSA_END}`);
    expect(shown).toContain('# old backup pk_live_[REDACTED]');
    expect(shown).toContain('# api_key = "example"');
  });

  it('fails closed on unterminated PEM private key blocks in arbitrary fields', async () => {
    const source = `blob = """\n${PEM_BEGIN}\nMIIBUNTERMINATEDSECRET1\nMIIBUNTERMINATEDSECRET2\n`;
    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/MIIBUNTERMINATEDSECRET1|MIIBUNTERMINATEDSECRET2/);
    expect(shown).toContain(`${PEM_BEGIN}[REDACTED]`);
  });

  it('refuses config show --json without leaking any stored secret', async () => {
    const root = await home();
    await writeFile(join(root, 'config.toml'), 'api_key = "pfy_live_nojson_secret"\n');
    const { deps, stdout, stderr } = harness(mockSdk().client, {
      env: { PREDICTEFY_HOME: root },
    });
    expect(await runCli(['config', 'show', '--json'], deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).not.toContain('nojson_secret');
  });

  it('is idempotent when applied twice to already-redacted config output', () => {
    const source = [
      'api_key = "pfy_live_idem_1"',
      'note = "pk_live_idem_2"',
      `signer = "0x${HEX_PRIVATE_KEY_BODY}"`,
      `pem = """\n${PEM_BEGIN}\nMIIBIDEM\n${PEM_END}\n"""`,
    ].join('\n');
    const once = redactApiKeys(source);
    const twice = redactApiKeys(once);
    expect(twice).toBe(once);
  });

  it('redacts scalar auth values while recursing into structured auth tables and objects', async () => {
    const toml = [
      'auth = "opaque_scalar_auth_1"',
      '[other]',
      'auth = { api_key = "pfy_live_nested_auth_2", base_url = "https://api.predictefy.com" }',
      '',
    ].join('\n');
    const shownToml = await showConfigOutput(toml);
    expect(shownToml).not.toMatch(/opaque_scalar_auth_1|nested_auth_2/);
    expect(shownToml).toContain('auth = "REDACTED"');
    expect(shownToml).toContain('base_url = "https://api.predictefy.com"');

    const yaml = [
      'auth:',
      '  api_key: pfy_live_yaml_auth_3',
      '  base_url: https://api.predictefy.com',
      '',
    ].join('\n');
    const shownYaml = await showConfigOutput(yaml);
    expect(shownYaml).not.toContain('yaml_auth_3');
    expect(shownYaml).toContain('base_url: https://api.predictefy.com');

    const json = JSON.stringify({
      auth: { apiKey: 'pfy_live_json_auth_4', baseUrl: 'https://api.predictefy.com' },
      scalar: { auth: 'opaque_json_auth_5' },
    });
    const shownJson = await showConfigOutput(json);
    expect(shownJson).not.toMatch(/json_auth_4|json_auth_5/);
    expect(JSON.parse(shownJson)).toEqual({
      auth: { apiKey: 'REDACTED', baseUrl: 'https://api.predictefy.com' },
      scalar: { auth: 'REDACTED' },
    });
  });

  it('redacts multi-line inline tables and inline entries after quoted punctuation', async () => {
    const source = [
      'profiles = {',
      '  prod = { note = "a=b, {c: d}", api_key = "pfy_live_multi_inline_1", tags = ["x", "y"], apiSecret = "multi_inline_2" },',
      '  dev = { api_key = "esc\\"quote_secret_3", name = "dev" }',
      '}',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/multi_inline_1|multi_inline_2|quote_secret_3/);
    expect(shown).toContain('note = "a=b, {c: d}"');
    expect(shown).toContain('tags = ["x", "y"]');
    expect(shown).toContain('name = "dev"');
  });

  it('keeps [credentials] section tracking accurate after braces inside a multi-line string', async () => {
    const source = [
      'note = """',
      'literal { brace inside prose',
      '"""',
      '[credentials]',
      'kalshi = "opaque_after_prose_brace"',
      '',
    ].join('\n');
    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('opaque_after_prose_brace');
    expect(shown).toContain('kalshi = "REDACTED"');
  });

  it('keeps sibling YAML list items readable after a nested secret mapping in a list item', async () => {
    const yaml = [
      'profiles:',
      '  - credentials:',
      '      kalshi: opaque_yaml_list_cred',
      '  - name: beta',
      '',
    ].join('\n');
    const shown = await showConfigOutput(yaml);
    expect(shown).not.toContain('opaque_yaml_list_cred');
    expect(shown).toContain('- name: beta');
  });
});

describe('CLI-01: adversarial boundary inputs for redactConfigValue and redactSecretTokens', () => {
  it('handles null, undefined, extreme floats, blank keys, sparse arrays, and non-plain objects', () => {
    expect(redactConfigValue(null)).toBeNull();
    expect(redactConfigValue(undefined)).toBeUndefined();
    expect(redactConfigValue(null, 'apiKey')).toBe('REDACTED');
    expect(redactConfigValue(Number.NaN)).toBeNaN();
    expect(redactConfigValue(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(redactConfigValue(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
    expect(redactConfigValue(Number.MAX_VALUE)).toBe(Number.MAX_VALUE);

    const sparse = new Array<unknown>(3);
    sparse[1] = 'pk_live_sparse_secret';
    const redactedSparse = redactConfigValue(sparse) as unknown[];
    expect(redactedSparse).toHaveLength(3);
    expect(0 in redactedSparse).toBe(false);
    expect(redactedSparse[1]).toBe('pk_live_[REDACTED]');
    expect(2 in redactedSparse).toBe(false);

    const date = new Date(0);
    const result = redactConfigValue({
      '': 'pk_test_blank_key_secret',
      '   ': 'safe',
      when: date,
      pk_live_leaked_in_key: 'ok',
    }) as Record<string, unknown>;
    expect(result['']).toBe('pk_test_[REDACTED]');
    expect(result['   ']).toBe('safe');
    expect(result.when).toBe(date);
    expect(result['pk_live_[REDACTED]']).toBe('ok');
    expect(JSON.stringify(result)).not.toMatch(/blank_key_secret|leaked_in_key/);
  });

  it('handles circular references, shared DAG references, and prototype keys safely', () => {
    const shared = { apiKey: 'pfy_live_shared_dag', label: 'ok' };
    const dag = { a: shared, b: shared };
    expect(redactConfigValue(dag)).toEqual({
      a: { apiKey: 'REDACTED', label: 'ok' },
      b: { apiKey: 'REDACTED', label: 'ok' },
    });

    const circular: Record<string, unknown> = { apiKey: 'pfy_live_cycle_secret' };
    circular.self = circular;
    const redactedCycle = redactConfigValue(circular) as Record<string, unknown>;
    expect(redactedCycle.apiKey).toBe('REDACTED');
    expect(redactedCycle.self).toBe('[CIRCULAR]');

    const secretCycle: Record<string, unknown> = { nested: 'opaque_cycle_cred' };
    secretCycle.self = secretCycle;
    const redactedSecretCycle = redactConfigValue({ credentials: secretCycle }) as Record<
      string,
      Record<string, unknown>
    >;
    expect(redactedSecretCycle.credentials?.nested).toBe('REDACTED');
    expect(redactedSecretCycle.credentials?.self).toBe('REDACTED');

    const protoPayload = JSON.parse(
      '{"__proto__":{"apiKey":"pk_live_proto_secret","ok":true}}',
    ) as Record<string, unknown>;
    const redactedProto = redactConfigValue(protoPayload) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).ok).toBeUndefined();
    expect(JSON.stringify(redactedProto)).not.toContain('proto_secret');
  });

  it('leaves empty strings and non-secret text untouched in redactSecretTokens', () => {
    expect(redactSecretTokens('')).toBe('');
    expect(redactSecretTokens('enabled = true')).toBe('enabled = true');
  });
});

describe('CLI-01: Codex R1 bypass regressions', () => {
  it('redacts embedded credential assignments inside non-sensitive multiline strings', async () => {
    const source = [
      'backup = """',
      'api_key = "opaque_key"',
      '"""',
      "backup_literal = '''",
      'api_secret = "opaque_literal_secret"',
      "'''",
      'base_url = "https://api.predictefy.com"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('opaque_key');
    expect(shown).not.toContain('opaque_literal_secret');
    expect(shown).toContain('api_key = "REDACTED"');
    expect(shown).toContain('api_secret = "REDACTED"');
    expect(shown).toContain('base_url = "https://api.predictefy.com"');

    const inlineMultiline = [
      'auth = { note = """',
      '}',
      '""", api_key = "opaque_after_inline_brace" }',
      '',
    ].join('\n');
    const shownInline = await showConfigOutput(inlineMultiline);
    expect(shownInline).not.toContain('opaque_after_inline_brace');
    expect(shownInline).toContain('api_key = "REDACTED"');
  });

  it('preserves secret context when an inline sensitive value spans multiple lines', async () => {
    const source = [
      'auth = { api_keys = [',
      '  "opaque_key"',
      '] }',
      'profiles = { prod = { credentials = {',
      '  kalshi = "opaque_nested_inline"',
      '}, base_url = "https://api.predictefy.com" } }',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('opaque_key');
    expect(shown).not.toContain('opaque_nested_inline');
    expect(shown).toContain('api_keys = "REDACTED"');
    expect(shown).toContain('credentials = "REDACTED"');
    expect(shown).toContain('base_url = "https://api.predictefy.com"');

    const unterminated = 'auth = { api_keys = [\n  "opaque_unterminated_inline"\n';
    expect(await showConfigOutput(unterminated)).not.toContain('opaque_unterminated_inline');
  });

  it('redacts all lines of ordinary multiline quoted credentials', async () => {
    const source = [
      'API_KEY="',
      'opaque_key',
      '"',
      "API_SECRET='",
      'opaque_single_line1',
      'opaque_single_line2',
      "'",
      'BASE_URL="https://api.predictefy.com"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('opaque_key');
    expect(shown).not.toContain('opaque_single_line1');
    expect(shown).not.toContain('opaque_single_line2');
    expect(shown).toContain('API_KEY="REDACTED"');
    expect(shown).toContain('API_SECRET="REDACTED"');
    expect(shown).toContain('BASE_URL="https://api.predictefy.com"');

    const unterminated = 'API_KEY="\nopaque_unclosed_body\n';
    expect(await showConfigOutput(unterminated)).not.toContain('opaque_unclosed_body');
  });

  it('redacts unquoted YAML credentials containing # without preceding whitespace', async () => {
    const source = [
      'password: alpha#bravo',
      'api_secret: part1#part2 # real comment',
      'auth: { password: inline#suffix, user: alice }',
      'credentials:',
      '  kalshi: nested#suffix',
      'passwords:',
      '  - list#suffix',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/alpha|bravo|part1|part2|inline#suffix|nested#suffix|list#suffix/);
    expect(shown).toContain('password: "REDACTED"\n');
    expect(shown).toContain('api_secret: "REDACTED" # real comment\n');
    expect(shown).toContain('user: alice');
  });

  it('redacts valid short HTTP Basic credentials without clobbering ordinary prose', async () => {
    const source = [
      'header = "Basic dXNlcjpwYXNz"',
      'short_header = "Basic YTpi"',
      'empty_pass = "Basic YTo="',
      'plan = "Basic plan"',
      'auth_mode = "Basic auth"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('dXNlcjpwYXNz');
    expect(shown).not.toContain('YTpi');
    expect(shown).not.toContain('YTo=');
    expect(shown).toContain('header = "Basic [REDACTED]"');
    expect(shown).toContain('short_header = "Basic [REDACTED]"');
    expect(shown).toContain('empty_pass = "Basic [REDACTED]"');
    expect(shown).toContain('plan = "Basic plan"');
    expect(shown).toContain('auth_mode = "Basic auth"');
  });

  it('decodes percent-encoded URL parameter names before matching sensitive keys', async () => {
    const source = [
      'proxy = "https://example.com/?api%5Fkey=opaque_key"',
      'alt = "https://example.com/?%61pi%5fkey=opaque_lower&limit=10#access%5Ftoken=opaque_frag"',
      'malformed = "https://example.com/?%ZZ=keep_me&limit=5"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toContain('opaque_key');
    expect(shown).not.toContain('opaque_lower');
    expect(shown).not.toContain('opaque_frag');
    expect(shown).toContain('proxy = "https://example.com/?api%5Fkey=[REDACTED]"');
    expect(shown).toContain(
      'alt = "https://example.com/?%61pi%5fkey=[REDACTED]&limit=10#access%5Ftoken=[REDACTED]"',
    );
    expect(shown).toContain('malformed = "https://example.com/?%ZZ=keep_me&limit=5"');
  });
});

describe('CLI-01: Codex R2 edge-case regressions', () => {
  it('preserves secret context for multiline YAML plain scalars inside flow maps', async () => {
    const exact = 'profile: { password: first\n  opaque_suffix, user: alice }\n';
    const shownExact = await showConfigOutput(exact);
    expect(shownExact).not.toMatch(/first|opaque_suffix/);
    expect(shownExact).toContain('password: "REDACTED"');
    expect(shownExact).toContain('user: alice');

    const closingBrace = [
      'profile: {',
      '  password: first_line',
      '    second_opaque',
      '}',
      'base_url: https://api.predictefy.com',
      '',
    ].join('\n');
    const shownBrace = await showConfigOutput(closingBrace);
    expect(shownBrace).not.toMatch(/first_line|second_opaque/);
    expect(shownBrace).toContain('password: "REDACTED"');
    expect(shownBrace).toContain('base_url: https://api.predictefy.com');

    const withComment = 'profile: { password: part_a\n  # comment\n  part_b, user: bob }\n';
    const shownComment = await showConfigOutput(withComment);
    expect(shownComment).not.toMatch(/part_a|part_b/);
    expect(shownComment).toContain('user: bob');

    const unclosed = 'profile: { password: unclosed_a\n  unclosed_opaque\n';
    const shownUnclosed = await showConfigOutput(unclosed);
    expect(shownUnclosed).not.toMatch(/unclosed_a|unclosed_opaque/);
  });

  it('redacts valid short HTTP Basic credentials encoded with Latin-1 and UTF-8', async () => {
    const source = [
      'header = "Basic YTrp"',
      'latin1_user = "Basic 6Tph"',
      'utf8_euro = "Basic YTrigqw="',
      'plan = "Basic plan"',
      'auth_mode = "Basic auth"',
      'mode = "Basic mode"',
      '',
    ].join('\n');

    const shown = await showConfigOutput(source);
    expect(shown).not.toMatch(/YTrp|6Tph|YTrigqw=/);
    expect(shown).toContain('header = "Basic [REDACTED]"');
    expect(shown).toContain('latin1_user = "Basic [REDACTED]"');
    expect(shown).toContain('utf8_euro = "Basic [REDACTED]"');
    expect(shown).toContain('plan = "Basic plan"');
    expect(shown).toContain('auth_mode = "Basic auth"');
    expect(shown).toContain('mode = "Basic mode"');
  });
});
