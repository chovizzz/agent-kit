import { afterEach, describe, expect, it } from 'vitest';
import { CONFIG, cliEnv, readExamples } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import type { Kind } from '../helpers/http-adapter-env.js';
import { KEY } from '../helpers/http-adapter-env.js';
import { KEY_ENV_LINE, installSeams } from '../helpers/real-compose-env.js';
import type { Counts } from '../helpers/real-compose-env.js';
import { startScriptStub } from '../helpers/script-stub.js';
import type { ScriptEntry, ScriptStub } from '../helpers/script-stub.js';

/**
 * C7.3(S2.8 补):真适配器(gateway / claude-api)经组合根,回环录放桩上跑两次完整 `kw build`(fixture 语料)。
 * 第二次:抽取全部命中缓存 -> 桩收到 0 个抽取请求、偏差报告 cache_hits > 0 且等于第一次的抽取请求数、抽取阶段不计费。
 * 说明:缓存只覆盖「抽取」;判定(verify)与整理(curate)按设计不缓存,第二次仍会出网,本用例对它们只断言「走桩、无未匹配」。
 */
const live: ScriptStub[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) await s.close();
});

const script = JSON.parse(
  new TextDecoder().decode(readExamples().get('fake-script.json') as Uint8Array),
) as { responses: ScriptEntry[] };

type Dev = {
  estimated: { extract: number; total: number };
  actual: { extract: number; verify: number; curate: number; total: number };
  cache_hits: number;
};

const approvals = (kind: Kind, endpoint: string): string =>
  (['extract', 'verify', 'curate'] as const)
    .map(
      (p, i) =>
        `${i === 0 ? '  approvals:\n' : ''}    - id: ap-${p}\n      purpose: ${p}\n      adapter: ${kind}\n      endpoint: ${endpoint}\n      account: acct\n      categories: [docs]\n      expires_at: '2027-01-01T00:00:00Z'\n      approved_by: tester\n      approved_on: '2026-05-01'\n`,
    )
    .join('');

async function setup(kind: Kind, endpoint: string): Promise<CliEnv> {
  const cli = cliEnv();
  const counts: Counts = { transports: 0, factories: 0 };
  installSeams(cli, kind, counts);
  const r = await cli.run(['init', '--name', 'demo', '--fixture']);
  if (r.code !== 0) throw new Error(r.err);
  const yaml = new TextDecoder().decode(cli.mem.readBytes(CONFIG));
  const patched = yaml
    .replace('  approvals: []\n', approvals(kind, endpoint))
    .replace(
      /  adapter: fake\n  fake:\n    script: [^\n]*\n    judge_script: [^\n]*\n/,
      `  adapter: ${kind}\n  endpoint_env: KW_TEST_ENDPOINT\n${KEY_ENV_LINE}\n  account: acct\n  models: {extract: m-x, verify: m-v, curate: m-c}\n`,
    );
  if (patched === yaml) throw new Error('yaml patch failed');
  cli.mem.writeFile(CONFIG, new TextEncoder().encode(patched));
  (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: endpoint, KW_TEST_API_KEY: KEY };
  return cli;
}

async function build(cli: CliEnv): Promise<{ code: number; dev: Dev; err: string }> {
  const r = await cli.run(['--config', CONFIG, '--json', 'build']);
  if (r.code !== 0) return { code: r.code, dev: {} as Dev, err: r.err };
  const out = JSON.parse(r.out) as { deviation_report: string };
  const D = (await cli.cfg()).paths.data_dir;
  const dev = JSON.parse(cli.mem.readText(`${D}/${out.deviation_report}`)) as Dev;
  return { code: 0, dev, err: '' };
}

describe.each(['gateway', 'claude-api'] as const)('%s:真适配器完整 build × 缓存(C7.3)', (kind) => {
  it('第二次 build:抽取零出网(桩无新增抽取请求)、cache_hits > 0 且等于首次抽取请求数、抽取阶段不计费;估算仍是上界', async () => {
    const stub = await startScriptStub(kind, script.responses);
    live.push(stub);
    const cli = await setup(kind, stub.origin);

    const b1 = await build(cli);
    expect(b1.err).toBe('');
    expect(b1.code).toBe(0);
    const ex1 = stub.byPurpose['extract'] ?? 0;
    expect(ex1).toBeGreaterThan(0);
    expect(stub.unmatched).toBe(0);
    expect(b1.dev.cache_hits).toBe(0);
    expect(b1.dev.actual.extract).toBeGreaterThan(0);

    const before = {
      total: stub.total,
      verify: stub.byPurpose['verify'] ?? 0,
      curate: stub.byPurpose['curate'] ?? 0,
    };
    const b2 = await build(cli);
    expect(b2.err).toBe('');
    expect(b2.code).toBe(0);
    // 抽取:零出网
    expect(stub.byPurpose['extract']).toBe(ex1);
    expect(b2.dev.cache_hits).toBeGreaterThan(0);
    expect(b2.dev.cache_hits).toBe(ex1);
    expect(b2.dev.actual.extract).toBe(0);
    // 估算是上界(缓存不改估算)
    expect(b2.dev.estimated.total).toBeGreaterThanOrEqual(b2.dev.actual.total);
    // 其余出网只能是判定 / 整理(不缓存),且都被桩正常应答
    expect(stub.unmatched).toBe(0);
    const d = (k: string): number => (stub.byPurpose[k] ?? 0) - before[k as 'verify' | 'curate'];
    expect(stub.total - before.total).toBe(d('verify') + d('curate'));
  });
});
