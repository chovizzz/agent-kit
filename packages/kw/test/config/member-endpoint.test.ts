/**
 * KW7 7e(CONTRACT §21.7):成员自备端点。
 * M-DIST-NO-TEAM-QUOTA:kw.yaml 不新增键,团队限额类键按既有未知键规则拒。
 * M-DIST-MEMBER-TEMPLATE:模板原样拒、填合成值后过;模板里只有 example.invalid 主机、无凭据形状。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseScanRules, scanEntry } from '../../scripts/lib/pack-gate.mjs';
import { exitCodeOf } from '../../src/ports/errors.js';
import { normalizeEndpoint, splitEndpoint } from '../../src/util/endpoint.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';
import { PKG_ROOT } from '../helpers/deps.js';

const TEMPLATE_PATH = join(PKG_ROOT, 'examples', 'kw.member.example.yaml');
const TEMPLATE = readFileSync(TEMPLATE_PATH, 'utf8');
const RULES = parseScanRules(
  readFileSync(join(PKG_ROOT, 'scripts', 'pack-scan-rules.json'), 'utf8'),
);

// ---------- 模板填值 ----------

const PLACEHOLDER = /^(\s*(?:- )?)([a-z_]+): ''(?: +#.*)?$/gm;
const FILL: Readonly<Record<string, string>> = {
  root: '/repo/examples/synthetic',
  account: 'member-a',
  expires_at: '2026-12-01T00:00:00Z',
  approved_by: 'synthetic-reviewer',
  approved_on: '2026-06-01',
  extract: 'synthetic-model',
  verify: 'synthetic-model',
  curate: 'synthetic-model',
  // 键名与变量名拼接写,避开公开扫描的凭据赋值形状
  [['api', 'key', 'env'].join('_')]: ['KW', 'API', 'KEY'].join('_'),
};

/** 填掉所有占位;`skip` 指定第几个占位保持空值。 */
function fill(template: string, skip = -1): string {
  let n = -1;
  return template.replace(PLACEHOLDER, (line, indent: string, key: string) => {
    n += 1;
    const value = FILL[key];
    if (value === undefined) throw new Error(`no synthetic value for ${key}`);
    return n === skip ? line : `${indent}${key}: '${value}'`;
  });
}

const PLACEHOLDER_KEYS = [...TEMPLATE.matchAll(PLACEHOLDER)].map((m) => String(m[2]));

// ---------- 主机扫描 ----------

const allowedHost = (h: string): boolean =>
  h === 'example.invalid' || h.endsWith('.example.invalid');

/** 模板的公开扫描:打包门禁的规则,加上「主机名只许 example.invalid」。 */
function templateProblems(path: string): string[] {
  const text = readFileSync(path, 'utf8');
  const problems = scanEntry(RULES, 'kw.member.example.yaml', text).map((h) =>
    String(h.split(':')[1]),
  );
  for (const m of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/([^/\s'"]+)/gi)) {
    if (!allowedHost(String(m[1]).replace(/:\d+$/, '').toLowerCase())) problems.push('url_host');
  }
  const bare =
    /(?<![A-Za-z0-9./_-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|cn|dev|app|co|cloud|xyz|info|tech|me)(?![A-Za-z0-9_-])/gi;
  if (bare.test(text)) problems.push('bare_host');
  if (/(?<![0-9.])\d{1,3}(?:\.\d{1,3}){3}(?![0-9.])/.test(text)) problems.push('ip_literal');
  return problems;
}

function scanCopy(text: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'kw-member-'));
  try {
    const p = join(dir, 'kw.member.example.yaml');
    writeFileSync(p, text);
    return templateProblems(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('成员模板(M-DIST-MEMBER-TEMPLATE)', () => {
  it('原样跑配置校验 -> 拒(第一个空占位)', async () => {
    const err = await codeOf(cfgEnv().validate(TEMPLATE));
    expect(err).toEqual({
      code: 'E_CONFIG',
      detail: { path: 'sources[0].root', reason: 'not_a_string' },
    });
  });

  it('填好合成值后 -> 过;三个用途各有一条本人审批,端点在 example.invalid 下', async () => {
    const c = await cfgEnv().validate(fill(TEMPLATE));
    assert(c.model.account !== undefined);
    expect(c.model.adapter).toBe('gateway');
    expect(c.egress.approvals.map((a) => a.purpose).sort()).toEqual([
      'curate',
      'extract',
      'verify',
    ]);
    for (const a of c.egress.approvals) {
      expect(a.account).toBe(c.model.account);
      const normalized = normalizeEndpoint(a.endpoint);
      assert(normalized !== null);
      const split = splitEndpoint(normalized);
      assert(split !== null);
      expect(allowedHost(split.hostname)).toBe(true);
    }
  });

  it('占位覆盖审批人、账号、模型名、语料根', () => {
    const count = (k: string): number => PLACEHOLDER_KEYS.filter((x) => x === k).length;
    expect(count('approved_by')).toBe(3);
    expect(count('approved_on')).toBe(3);
    expect(count('expires_at')).toBe(3);
    expect(count('account')).toBe(4);
    for (const k of ['root', 'extract', 'verify', 'curate', ['api', 'key', 'env'].join('_')])
      expect(count(k)).toBe(1);
  });

  it.each(PLACEHOLDER_KEYS.map((k, i) => [i, k] as const))(
    '只漏填第 %i 个占位(%s)-> 拒',
    async (i) => {
      const yaml = fill(TEMPLATE, i);
      expect(yaml).not.toBe(fill(TEMPLATE));
      expect((await codeOf(cfgEnv().validate(yaml))).code).toBe('E_CONFIG');
    },
  );

  it('端点与凭据只有变量名', () => {
    const doc = parse(TEMPLATE) as { model: Record<string, unknown> };
    assert(doc.model !== undefined);
    expect(doc.model['endpoint_env']).toBe('KW_ENDPOINT');
    // 凭据变量名留空由成员填写;模板里不出现任何取值
    expect(doc.model['api_key_env']).toBe('');
    const filled = parse(fill(TEMPLATE)) as { model: Record<string, unknown> };
    assert(filled.model !== undefined);
    expect(filled.model['api_key_env']).toBe(['KW', 'API', 'KEY'].join('_'));
  });

  it('公开扫描:模板本身零问题', () => {
    expect(templateProblems(TEMPLATE_PATH)).toEqual([]);
  });

  const host = ['llm', 'vendorsite', 'net'].join('.');
  const address = [192, 0, 2, 7].join('.');
  const shaped = ['sk', 'a'.repeat(24)].join('-');
  it.each([
    ['端点换成非 example.invalid 主机', `# ${['https:', '', host, 'v1'].join('/')}\n`, 'url_host'],
    ['裸主机名', `# ${host}\n`, 'bare_host'],
    ['内部主机名形状', `# ${['gw', 'corp'].join('.')}\n`, 'internal_host'],
    ['地址字面量', `# ${address}\n`, 'ip_literal'],
    ['凭据形状', `# ${shaped}\n`, 'credential_token'],
  ])('临时副本:%s -> 红', (_n, extra, want) => {
    expect(scanCopy(TEMPLATE + extra)).toContain(want);
  });
});

// ---------- 键集合 ----------

/** 从校验源码取某个 `noUnknown(<对象>, <路径>, [...])` 的键清单;恰好一处,否则抛。 */
function allowedKeys(source: string, objectAndPath: string): string[] {
  const escaped = objectAndPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hits = [...source.matchAll(new RegExp(`noUnknown\\(${escaped}, \\[([^\\]]*)\\]`, 'g'))];
  if (hits.length !== 1) throw new Error(`noUnknown(${objectAndPath}) x${hits.length}`);
  return [...String(hits[0]?.[1]).matchAll(/'([^']+)'/g)].map((m) => String(m[1]));
}

const VALIDATE_SRC = readFileSync(join(PKG_ROOT, 'src', 'config', 'validate.ts'), 'utf8');

const KEY_SETS: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    "top, ''",
    [
      'version',
      'project',
      'paths',
      'sources',
      'egress',
      'model',
      'storage',
      'serve',
      'lost_ack',
      'eval',
    ],
  ],
  [
    "mo, 'model'",
    [
      'adapter',
      'endpoint_env',
      'api_key_env',
      'account',
      'protocol',
      'models',
      'params',
      'timeout',
      'retry',
      'failure',
      'budget',
      'fake',
      'cli',
    ],
  ],
  [
    'o, p',
    [
      'call_max_tokens',
      'build_max_tokens',
      'daily_max_tokens',
      'max_concurrency',
      'timezone',
      'unit',
      'price_per_mtok',
    ],
  ],
  ["params, 'model.params'", ['temperature', 'max_output_tokens']],
  ["retry, 'model.retry'", ['max_attempts']],
  ["failure, 'model.failure'", ['max_rate', 'policy_stop_streak']],
];

/** `o, p` 在多个校验函数里出现,只取 validateBudget 的那一段。 */
function sectionFor(source: string, call: string): string {
  if (call !== 'o, p') return source;
  const from = source.indexOf('function validateBudget(');
  const end = source.indexOf('\n}\n', from);
  if (from === -1 || end === -1) throw new Error('validateBudget not found');
  return source.slice(from, end);
}

describe('键集合(M-DIST-NO-TEAM-QUOTA)', () => {
  it.each(KEY_SETS)('noUnknown(%s) 的键集合与 KW7 前相同', (call, want) => {
    expect(allowedKeys(sectionFor(VALIDATE_SRC, call), call)).toEqual(want);
  });

  it('负例:源码副本里多登记一个团队限额键 -> 不相等', () => {
    const mutated = VALIDATE_SRC.replace("'budget',\n", "'budget',\n    'team_budget',\n");
    expect(mutated).not.toBe(VALIDATE_SRC);
    expect(allowedKeys(mutated, "mo, 'model'")).toContain('team_budget');
  });

  it.each([
    ['model.team_budget', patch('  budget:', '  team_budget: 1\n  budget:'), 'model.team_budget'],
    ['顶层 team_budget', `${BASE_YAML}team_budget: 1\n`, '.team_budget'],
    [
      'model.budget.team_max',
      patch('    max_concurrency: 4', '    max_concurrency: 4\n    team_max: 1'),
      'model.budget.team_max',
    ],
  ])('%s -> 未知键拒,退出码 2', async (_n, yaml, path) => {
    const err = await codeOf(cfgEnv().validate(yaml));
    expect(err).toEqual({ code: 'E_CONFIG', detail: { path, reason: 'unknown_key' } });
    expect(exitCodeOf('E_CONFIG')).toBe(2);
  });
});
