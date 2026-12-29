import { afterEach, describe, expect, it } from 'vitest';
import { replayText } from '../../src/budget/ledger-core.js';
import { parseFreeze, parsePairs } from '../../src/eval/judge-pairs.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { verifyQualityReport } from '../../src/eval/judge-quality.js';
import type { QualityReport } from '../../src/eval/judge-quality.js';
import { JUDGE_PROMPT_VERSION } from '../../src/model/judge.js';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { sha256Hex } from '../../src/util/hash.js';
import { CONFIG, FIXTURE_ROOT, cliEnv, readExamples } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Kind } from '../helpers/http-adapter-env.js';
import { KEY_ENV_LINE, installSeams } from '../helpers/real-compose-env.js';
import type { Counts } from '../helpers/real-compose-env.js';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';

/** S2.5c:`kw eval-judge` 经组合根真装配 + 回环桩。回环来源只证明机制,报告必被 verifyQualityReport 判 FAIL。 */
const live: ReplayServer[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});

const ex = readExamples();
const get = (n: string): Uint8Array => ex.get(`judge-quality/${n}`) as Uint8Array;
const freeze = parseFreeze(get('FREEZE.json'));
const pairs: JudgePair[] = parsePairs(get('pairs.json'), freeze.pairs_sha256);
const counts = {
  n_unsupported: pairs.filter((p) => p.label === 'unsupported').length,
  n_supported: pairs.filter((p) => p.label === 'supported').length,
};

type Answer = (p: JudgePair) => { status: number; verdicts: Record<string, string> };
const oracleAnswer: Answer = (p) => ({
  status: 200,
  verdicts: p.expected as Record<string, string>,
});

async function stub(kind: Kind, answer: Answer = oracleAnswer): Promise<ReplayServer> {
  const v = VENDORS[kind];
  const steps = pairs.map((p) => {
    const a = answer(p);
    const body =
      a.status === 200
        ? JSON.stringify(v.ok(JSON.stringify({ verdicts: a.verdicts }), v.usage(40, 12)))
        : '{}';
    return { respond: { status: a.status, body } };
  });
  const s = await startReplayServer(parseCassette({ steps }), { expectCred: v.auth(KEY) });
  live.push(s);
  return s;
}

const ap = (kind: Kind, endpoint: string, cats: string): string =>
  (['extract', 'verify', 'curate'] as const)
    .map(
      (p, i) =>
        `${i === 0 ? '  approvals:\n' : ''}    - id: ap-${p}\n      purpose: ${p}\n      adapter: ${kind}\n      endpoint: ${endpoint}\n      account: acct\n      categories: [${cats}]\n      expires_at: '2027-01-01T00:00:00Z'\n      approved_by: tester\n      approved_on: '2026-05-01'\n`,
    )
    .join('');

type Setup = { cli: CliEnv; counts: Counts; env: Record<string, string | undefined> };
async function setup(
  kind: Kind,
  endpoint: string,
  o: {
    cats?: string;
    env?: Record<string, string | undefined>;
    approvalEndpoint?: string;
    alsoApproved?: string;
  } = {},
): Promise<Setup> {
  const cli = cliEnv();
  const c: Counts = { transports: 0, factories: 0 };
  installSeams(cli, kind, c);
  const r = await cli.run(['init', '--name', 'demo', '--fixture']);
  if (r.code !== 0) throw new Error(r.err);
  const yaml = new TextDecoder().decode(cli.mem.readBytes(CONFIG));
  const patched = yaml
    .replace(
      '  approvals: []\n',
      ap(kind, o.approvalEndpoint ?? endpoint, o.cats ?? 'docs, synthetic-judge-eval') +
        (o.alsoApproved === undefined
          ? ''
          : ap(kind, o.alsoApproved, o.cats ?? 'docs, synthetic-judge-eval')
              .replace('  approvals:\n', '')
              .replace(/id: ap-/g, 'id: apb-')),
    )
    .replace(
      /  adapter: fake\n  fake:\n    script: [^\n]*\n    judge_script: [^\n]*\n/,
      `  adapter: ${kind}\n  endpoint_env: KW_TEST_ENDPOINT\n${KEY_ENV_LINE}\n  account: acct\n  models: {extract: m-x, verify: m-v, curate: m-c}\n`,
    );
  if (patched === yaml) throw new Error('yaml patch failed');
  cli.mem.writeFile(CONFIG, new TextEncoder().encode(patched));
  const env = o.env ?? { KW_TEST_ENDPOINT: endpoint, KW_TEST_API_KEY: KEY };
  (cli.host as { env: unknown }).env = env;
  return { cli, counts: c, env };
}
const silent = (s: ReplayServer): void => {
  expect(s.connections).toBe(0);
  expect(s.bytesIn).toBe(0);
};
const evalDir = async (cli: CliEnv): Promise<string> => `${(await cli.cfg()).paths.data_dir}/eval`;
const reportOf = async (cli: CliEnv): Promise<{ path: string; r: QualityReport }> => {
  const dir = await evalDir(cli);
  const names = cli.mem.list(dir).filter((n) => /^judge-quality-.*\.json$/.test(n));
  expect(names).toHaveLength(1);
  const path = `${dir}/${names[0]}`;
  return { path, r: JSON.parse(cli.mem.readText(path)) as QualityReport };
};
const codeOf = (err: string): string => /error: (E_[A-Z_]+)/.exec(err)?.[1] ?? 'none';

describe.each(['gateway', 'claude-api'] as const)('%s:kw eval-judge', (kind) => {
  it('回环桩 + oracle:48 次判定请求、报告写 D/eval、字段齐;回环来源 -> verifyQualityReport FAIL,退出码 5', async () => {
    const A = await stub(kind);
    const w = await setup(kind, A.origin);
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(codeOf(r.err)).toBe('E_EVAL_JUDGE_FAIL');
    expect(r.code).toBe(5);
    expect(A.requests).toHaveLength(pairs.length);
    const { path, r: rep } = await reportOf(w.cli);
    // M-JUDGE-REPORT-RELPATH:输出只给相对 data_dir 的路径,不带本机目录
    const D = (await w.cli.cfg()).paths.data_dir;
    expect(r.out).toContain(`report_file: ${path.slice(D.length + 1)}\n`);
    expect(r.out).not.toContain(D);
    expect(rep).toMatchObject({
      adapter: kind,
      model: 'm-v',
      endpoint_kind: 'loopback',
      prompt_version: JUDGE_PROMPT_VERSION,
      wire_version: (kind === 'gateway' ? gatewayCodec : claudeApiCodec).wire_version,
      pairs_sha256: freeze.pairs_sha256,
      ...counts,
      missed: 0,
      false_rejected: 0,
      verdict: 'PASS',
    });
    const v = verifyQualityReport(rep, freeze, counts);
    expect(v.ok === false && v.reasons).toContain('endpoint_kind_not_remote');
    expect(rep.endpoint_origin_sha256).toBe(sha256Hex(A.origin));
    expect(r.out).toContain('accepted: false');
  });

  it('M-JUDGE-REPORT-RELPATH:--json 的 report_file 是相对 data_dir 的路径,接上即是落盘的那份', async () => {
    const A = await stub(kind);
    const w = await setup(kind, A.origin);
    const r = await w.cli.run(['--config', CONFIG, '--json', 'eval-judge']);
    expect(r.code).toBe(5); // 回环来源:先出结果再判 FAIL
    const out = JSON.parse(r.out) as { report_file: string };
    const D = (await w.cli.cfg()).paths.data_dir;
    expect(out.report_file).toBe((await reportOf(w.cli)).path.slice(D.length + 1));
    expect(out.report_file).toMatch(/^eval\/judge-quality-[^/]+\.json$/);
    expect(r.out + r.err).not.toContain(D);
  });

  it('装配后 env 改投另一个同样已批准的端点:整次跑批固定在装配时批准的目的地(请求全到 A、B 零连接),报告来源哈希是 A 的', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const env: Record<string, string | undefined> = { KW_TEST_ENDPOINT: A.origin };
    // 凭据在装配时的核对处被读一次:此刻起端点变量指向 B(此前端点已按 A 解析、已审批)
    Object.defineProperty(env, 'KW_TEST_API_KEY', {
      configurable: true,
      get() {
        env['KW_TEST_ENDPOINT'] = B.origin;
        return KEY;
      },
    });
    const w = await setup(kind, A.origin, { env, alsoApproved: B.origin });
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(codeOf(r.err)).toBe('E_EVAL_JUDGE_FAIL'); // 回环来源:报告被判 FAIL,与本用例要证的无关
    expect(env['KW_TEST_ENDPOINT']).toBe(B.origin);
    expect(A.requests).toHaveLength(pairs.length);
    silent(B);
    const { r: rep } = await reportOf(w.cli);
    expect(rep.endpoint_origin_sha256).toBe(sha256Hex(A.origin));
  });

  it('报告 17 个键、不含 URL / 主机 / 凭据;tokens_charged 等于账本 settle 之和;文件 0600', async () => {
    const A = await stub(kind);
    const w = await setup(kind, A.origin);
    await w.cli.run(['--config', CONFIG, 'eval-judge']);
    const { path, r } = await reportOf(w.cli);
    expect(Object.keys(r)).toHaveLength(17);
    const text = w.cli.mem.readText(path);
    expect(text).not.toContain(A.origin);
    expect(text).not.toContain(['127', '0', '0', '1'].join('.'));
    expect(text).not.toContain(KEY);
    expect(w.cli.mem.modeOf(path) & 0o777).toBe(0o600);
    const ledger = replayText(
      w.cli.mem.readText(`${(await w.cli.cfg()).paths.data_dir}/ledger/usage.jsonl`),
    ).state.rows;
    const charged = ledger.reduce((a, row) => a + (row.t === 'settle' ? row.charged : 0), 0);
    expect(r.tokens_charged).toBe(charged);
    expect(charged).toBeGreaterThan(0);
    const reserves = ledger.filter((x) => x.t === 'reserve');
    expect(reserves).toHaveLength(pairs.length);
    expect(reserves.every((x) => x.t === 'reserve' && x.purpose === 'verify')).toBe(true);
    // 凭据哨兵不出现在账本 / stdout / stderr
    expect(
      w.cli.mem.readText(`${(await w.cli.cfg()).paths.data_dir}/ledger/usage.jsonl`),
    ).not.toContain(KEY);
  });

  it('桩永远答「全部 supported」:召回 0 -> 报告 verdict FAIL、退出码 5', async () => {
    const A = await stub(kind, (p) => ({
      status: 200,
      verdicts: Object.fromEntries(Object.keys(p.fields).map((k) => [k, 'supported'])),
    }));
    const w = await setup(kind, A.origin);
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(5);
    const { r: rep } = await reportOf(w.cli);
    expect(rep).toMatchObject({
      missed: counts.n_unsupported,
      false_rejected: 0,
      recall: 0,
      verdict: 'FAIL',
    });
  });

  it('桩全回 400(协议错误,不重试):失败 != 被拒 -> 全部记漏 / 误拒,verdict FAIL,绝不当作「全拒」得高召回', async () => {
    const A = await stub(kind, () => ({ status: 400, verdicts: {} }));
    const w = await setup(kind, A.origin);
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(5);
    const { r: rep } = await reportOf(w.cli);
    expect(rep).toMatchObject({
      missed: counts.n_unsupported,
      false_rejected: counts.n_supported,
      recall: 0,
      false_reject: 1,
      verdict: 'FAIL',
    });
  });

  it('缺凭据(变量未设 / 空)-> 退出码 3 E_ADAPTER_CREDENTIAL;工厂 / 传输未构造,桩零连接,无报告', async () => {
    for (const val of [undefined, '']) {
      const A = await stub(kind);
      const w = await setup(kind, A.origin, {
        env: { KW_TEST_ENDPOINT: A.origin, ...(val === undefined ? {} : { KW_TEST_API_KEY: val }) },
      });
      const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
      expect(r.code).toBe(3);
      expect(codeOf(r.err)).toBe('E_ADAPTER_CREDENTIAL');
      expect(w.counts).toEqual({ transports: 0, factories: 0 });
      silent(A);
      expect(w.cli.mem.exists(await evalDir(w.cli))).toBe(false);
    }
  });

  it('缺端点变量(未设 / 空)-> 退出码 3(契约 §16.6:缺 env 不是配置语法错);非空但格式非法仍是 E_CONFIG 2;工厂 / 传输未构造,零连接', async () => {
    for (const val of [undefined, '']) {
      const A = await stub(kind);
      const w = await setup(kind, A.origin, {
        env: { KW_TEST_API_KEY: KEY, ...(val === undefined ? {} : { KW_TEST_ENDPOINT: val }) },
      });
      const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
      expect(r.code).toBe(3);
      expect(codeOf(r.err)).toBe('E_ADAPTER_UNAVAILABLE');
      expect(w.counts).toEqual({ transports: 0, factories: 0 });
      silent(A);
    }
    const B = await stub(kind);
    const w = await setup(kind, B.origin, {
      env: { KW_TEST_ENDPOINT: 'not a url', KW_TEST_API_KEY: KEY },
    });
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(2);
    expect(codeOf(r.err)).toBe('E_CONFIG');
    silent(B);
  });

  it('只有 build 审批(类别不含 synthetic-judge-eval)-> 退出码 3 E_APPROVAL_DESTINATION;工厂 / 传输未构造,零连接', async () => {
    const A = await stub(kind);
    const w = await setup(kind, A.origin, { cats: 'docs' });
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(3);
    expect(codeOf(r.err)).toBe('E_APPROVAL_DESTINATION');
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
    silent(A);
  });

  it('审批的端点与 env 不符 -> 退出码 3,零连接(目的地仍现取、与审批核对)', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const w = await setup(kind, A.origin, { approvalEndpoint: B.origin });
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(3);
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
    silent(A);
    silent(B);
  });

  it('对集被改一字节 -> 退出码 3 E_EVAL_JUDGE_PAIRS,在构造适配器之前拒绝(零连接、零构造)', async () => {
    const A = await stub(kind);
    const w = await setup(kind, A.origin);
    const p = `${FIXTURE_ROOT}/judge-quality/pairs.json`;
    const b = new Uint8Array(get('pairs.json'));
    b[b.length - 3] = (b[b.length - 3] as number) ^ 1;
    w.cli.mem.writeFile(p, b);
    const r = await w.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(3);
    expect(codeOf(r.err)).toBe('E_EVAL_JUDGE_PAIRS');
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
    silent(A);
  });
});

describe('kw eval-judge:不是真适配器 / 参数', () => {
  it('fake 适配器配置 -> 退出码 3 E_ADAPTER_UNAVAILABLE(fake 来源的报告永远不是证据,命令直接拒绝)', async () => {
    const cli = cliEnv();
    await cli.run(['init', '--name', 'demo', '--fixture']);
    const r = await cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(3);
    expect(codeOf(r.err)).toBe('E_ADAPTER_UNAVAILABLE');
  });
  it('多余参数 -> 退出码 2', async () => {
    const cli = cliEnv();
    await cli.run(['init', '--name', 'demo', '--fixture']);
    const r = await cli.run(['--config', CONFIG, 'eval-judge', '--x']);
    expect(r.code).toBe(2);
  });
});
