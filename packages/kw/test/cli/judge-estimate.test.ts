import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_OVERHEAD_TOKENS, WIRE_OVERHEAD_BYTES } from '../../src/adapters/wire-bound.js';
import { JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import type { SyntheticPlan } from '../../src/realcorpus/synthetic-plan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { cliEnv, readExamples, CONFIG as FIXTURE_CONFIG } from '../helpers/cli-env.js';
import { DATA_DIR, estimateWorld, isWriteOp, realYaml } from '../helpers/real-estimate-env.js';
import type { World } from '../helpers/real-estimate-env.js';
import { OUT } from '../corpus/env.js';
import { CONFIG_PATH, CTL } from '../real-corpus/env.js';

/**
 * KW5 S5.2c-2(CONTRACT §19.25):`kw eval-judge --estimate [--write-report]`(real)。全部离线:内存文件系统、合成对集 / 语料、真 YAML 走真实 `readConfig`;
 * 探针沿用 S5.3b-1 的世界(env 哨兵 / fs 录制 / 工厂与 fetch 计数)。
 */
afterEach(() => vi.restoreAllMocks());

const EST = ['eval-judge', '--estimate', '--config', CONFIG_PATH, '--json'];
const WRITE = ['eval-judge', '--estimate', '--write-report', '--config', CONFIG_PATH, '--json'];
const EVAL_DIR = `${DATA_DIR}/eval`;
const ACC = `${CTL}/synth-acceptance.json`;
const BUD = `${CTL}/synth-budget.json`;
const SYNTH_BLOCK = `  synthetic_batch:
    acceptance_record:
      path: ${ACC}
    budget_confirmation:
      path: ${BUD}
`;
const code = (e: string): string => /^error: (\S+)/.exec(e)?.[1] ?? 'NONE';
const examples = readExamples();
const dec = (n: string): string =>
  new TextDecoder().decode(examples.get(`judge-quality/${n}`) as Uint8Array);
type Pair = Parameters<typeof judgeUser>[0] & { id: string };

/** 把冻结对集三个文件放进世界的夹具根(`/fx/judge-quality`);`pairs` 给定则重算摘要并自洽改写。 */
function putPairs(w: World, pairs?: unknown[]): void {
  const dir = '/fx/judge-quality';
  if (pairs === undefined) {
    for (const n of ['FREEZE.json', 'PAIRS.sha256', 'pairs.json'])
      w.mem.writeFile(`${dir}/${n}`, examples.get(`judge-quality/${n}`) as Uint8Array);
    return;
  }
  const bytes = utf8(JSON.stringify(pairs));
  const sha = sha256Hex(bytes);
  const freeze = { ...JSON.parse(dec('FREEZE.json')), pairs_sha256: sha };
  w.mem.writeFile(`${dir}/pairs.json`, bytes);
  w.mem.writeFile(`${dir}/FREEZE.json`, utf8(JSON.stringify(freeze)));
  w.mem.writeFile(
    `${dir}/PAIRS.sha256`,
    utf8(dec('PAIRS.sha256').replace(/^[0-9a-f]{64}( {2}pairs\.json)$/m, `${sha}$1`)),
  );
}
async function world(
  o: {
    synth?: boolean;
    protected?: boolean;
    yaml?: Parameters<typeof realYaml>[1];
    pairs?: unknown[];
    proto?: boolean;
  } = {},
): Promise<World> {
  const w = await estimateWorld({ protectedPresent: o.protected === true });
  let y = realYaml(w.s, o.yaml);
  if (o.synth === true) y = y.replace('\nmodel:\n', `\n${SYNTH_BLOCK}model:\n`);
  if (o.proto === true)
    y = y.replace('  adapter: gateway\n', '  adapter: gateway\n  protocol: responses\n');
  w.mem.overwrite(CONFIG_PATH, y);
  putPairs(w, o.pairs);
  return w;
}
const plansOf = (w: World): { q: SyntheticPlan; s: SyntheticPlan } => {
  const names = w.mem.list(EVAL_DIR);
  const read = (re: RegExp): SyntheticPlan => {
    const hit = names.filter((n) => re.test(n));
    expect(hit.length, `eval 目录条目:${names.join(',')}`).toBe(1);
    return (
      JSON.parse(w.mem.readText(`${EVAL_DIR}/${hit[0] as string}`)) as { plan: SyntheticPlan }
    ).plan;
  };
  return {
    q: read(/^estimate-judge_quality-[0-9a-f]{64}\.json$/),
    s: read(/^estimate-smoke-[0-9a-f]{64}\.json$/),
  };
};
const digestsOf = async (w: World): Promise<[string, string]> => {
  const r = await w.run(EST);
  expect(r.code, r.err).toBe(0);
  const f = w.fields() as {
    judge_quality: { plan_sha256: string };
    smoke: { plan_sha256: string };
  };
  return [f.judge_quality.plan_sha256, f.smoke.plan_sha256];
};
const evalListing = (w: World): string[] => {
  try {
    return w.mem.list(EVAL_DIR);
  } catch {
    return [];
  }
};
function expectInert(w: World): void {
  expect(w.fsLog.filter(isWriteOp)).toEqual([]);
  expect(w.factories).toEqual([]);
  expect(w.fetchCalls()).toBe(0);
  expect(w.envLog.violations).toEqual([]);
  expect(w.envLog.gets).toEqual([]);
}

describe('估算(默认路径:零写入)', () => {
  it('退出码 0;stdout 键集固定;质量批 calls = 48、冒烟 calls = 1;零写入、零 env 读取、零工厂、零 fetch', async () => {
    const w = await world();
    const r = await w.run(EST);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('');
    const f = w.fields();
    expect(Object.keys(f).sort()).toEqual(['estimate_scope', 'judge_quality', 'note', 'smoke']);
    expect(f['estimate_scope']).toBe('synthetic_batch');
    expect(f['note']).toBe('not_a_budget_confirmation');
    const q = f['judge_quality'] as Record<string, number>;
    const s = f['smoke'] as Record<string, number>;
    expect(Object.keys(q).sort()).toEqual(['calls', 'per_pass', 'plan_sha256', 'worst']);
    expect(q['calls']).toBe(48);
    expect(s['calls']).toBe(1);
    expectInert(w);
    expect(evalListing(w)).toEqual([]);
  });
  it('数值独立复算:输入上界 = JSON 字节(system + user)+ 模型名 + 固定信封;输出 = calls × 512;worst = per_pass × retry', async () => {
    const w = await world();
    await w.run(WRITE);
    const { q, s } = plansOf(w);
    const pairs = JSON.parse(dec('pairs.json')) as Pair[];
    const jb = (t: string): number => utf8(JSON.stringify(t)).length;
    const bound = (p: Pair): number =>
      jb(JUDGE_SYSTEM) +
      jb(judgeUser({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields })) +
      jb('m-v') +
      WIRE_OVERHEAD_BYTES +
      PROVIDER_OVERHEAD_TOKENS;
    const bounds = pairs.map(bound);
    const retry = (await w.loadCfg()).model.retry.max_attempts;
    expect(q.tokens.input).toBe(bounds.reduce((a, b) => a + b, 0));
    expect(q.tokens.output).toBe(48 * 512);
    expect(q.tokens.worst).toBe((q.tokens.input + q.tokens.output) * retry);
    expect(q.model).toBe('m-v');
    expect(q.pairs_sha256).toBe(JSON.parse(dec('FREEZE.json')).pairs_sha256);
    // 冒烟取最大一对的上界:不低于任何一对
    expect(s.calls).toBe(1);
    expect(s.tokens.input).toBe(Math.max(...bounds));
    expect(s.tokens.worst).toBe((s.tokens.input + 512) * retry);
    expect(s.tokens.worst).toBeLessThan(q.tokens.worst);
  });
  it('stdout 的摘要与落盘计划一致', async () => {
    const w = await world();
    await w.run(WRITE);
    const { q, s } = plansOf(w);
    const f = w.fields() as {
      judge_quality: { plan_sha256: string };
      smoke: { plan_sha256: string };
    };
    expect(f.judge_quality.plan_sha256).toBe(planDigest(q));
    expect(f.smoke.plan_sha256).toBe(planDigest(s));
  });
});

describe('P22:不读 egress.synthetic_batch 指向的两个文件(M-SYNBATCH-NO-READ)', () => {
  it.each([false, true])(
    '文件%s存在:估算照常出报告;对两个路径的 fs 调用数 = 0;不读任何 env',
    async (present) => {
      const w = await world({ synth: true, protected: false });
      if (present) {
        w.mem.writeFile(ACC, '{}');
        w.mem.writeFile(BUD, '{}');
      }
      w.fsLog.length = 0;
      const r = await w.run(WRITE);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toBe('report judge_quality written\nreport smoke written\n');
      expect(w.fsLog.filter((o) => o.path === ACC || o.path === BUD)).toEqual([]);
      expect(w.fsLog.filter((o) => (o.path ?? '').includes('synth-'))).toEqual([]);
      // 配置本身读过(含块);对集三个文件读过
      expect(w.fsLog.some((o) => o.path === CONFIG_PATH)).toBe(true);
      expect(w.fsLog.some((o) => o.path === '/fx/judge-quality/pairs.json')).toBe(true);
      expect(w.envLog.gets).toEqual([]);
      expect(w.envLog.violations).toEqual([]);
      expect(w.factories).toEqual([]);
      expect(w.fetchCalls()).toBe(0);
    },
  );
  it('不读 pin / grant / 真语料验收 / 预算 / 质量报告:受控记录与 pin 全部存在时也零触碰', async () => {
    const w = await world({ protected: true });
    w.fsLog.length = 0;
    const r = await w.run(WRITE);
    expect(r.code, r.err).toBe(0);
    const touched = w.fsLog.map((o) => o.path ?? '');
    for (const n of ['grant.json', 'acceptance.json', 'budget.json', 'quality.json', 'REALCORPUS'])
      expect(
        touched.filter((p) => p.includes(n)),
        n,
      ).toEqual([]);
    // 语料根只在配置校验期被 realpath / lstat(元数据,与 b-1 同一 readConfig;r1 实测 10 次:根本身 7 次、其父目录 2 次、realpath 3 次),
    // 估算入口不得 open / opendir / 读其下任何条目:对语料根及其子树的操作只允许 lstat / realpath 且路径恰为根或其父
    const rootOps = w.fsLog.filter((o) => (o.path ?? '').startsWith(OUT));
    expect(
      rootOps.filter(
        (o) =>
          !['lstat', 'realpath'].includes(o.op) || ![OUT, `${OUT}/corpus`].includes(o.path ?? ''),
      ),
    ).toEqual([]);
    expect(touched.filter((p) => p.startsWith(`${OUT}/corpus/`))).toEqual([]);
    expect(w.envLog.gets).toEqual([]);
  });
});

describe('--write-report:落盘与幂等', () => {
  it('首次:两份报告(质量批 / 冒烟),0600 / 0700;stderr 两行固定文本;报告只含 plan 与 required', async () => {
    const w = await world();
    const r = await w.run(WRITE);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report judge_quality written\nreport smoke written\n');
    expect(w.mem.list(EVAL_DIR).length).toBe(2);
    expect(w.mem.modeOf(EVAL_DIR) & 0o777).toBe(0o700);
    for (const n of w.mem.list(EVAL_DIR)) {
      expect(w.mem.modeOf(`${EVAL_DIR}/${n}`) & 0o777).toBe(0o600);
      const j = JSON.parse(w.mem.readText(`${EVAL_DIR}/${n}`)) as {
        kind: string;
        plan_sha256: string;
        plan: SyntheticPlan;
        required: unknown;
        note: string;
      };
      expect(Object.keys(j).sort()).toEqual([
        'kind',
        'kw_estimate_report',
        'note',
        'plan',
        'plan_sha256',
        'required',
      ]);
      expect(n).toBe(`estimate-${j.kind}-${j.plan_sha256}.json`);
      expect(j.required).toEqual({ min_max_tokens: j.plan.tokens.worst });
      expect(planDigest(j.plan)).toBe(j.plan_sha256);
      expect(j.note).toBe('not_a_budget_confirmation');
    }
    const text = w.mem
      .list(EVAL_DIR)
      .map((n) => w.mem.readText(`${EVAL_DIR}/${n}`))
      .join('');
    for (const bad of [
      '/safe',
      '/data',
      '/store',
      'KW_TEST',
      'limits',
      'daily',
      'min_build_max_tokens',
    ])
      expect(text.includes(bad), bad).toBe(false);
  });
  it('同输入第二次:零写入、`unchanged`、字节不变;改预算数值后重跑不冲突', async () => {
    const w = await world();
    await w.run(WRITE);
    const snap = w.mem.list(EVAL_DIR).map((n) => [n, w.mem.readText(`${EVAL_DIR}/${n}`)]);
    for (const y of [undefined, { call: 900_000 }, { build: 40_000_000 }, { daily: 200_000_000 }]) {
      w.mem.overwrite(CONFIG_PATH, realYaml(w.s, y));
      w.fsLog.length = 0;
      const r = await w.run(WRITE);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toBe('report judge_quality unchanged\nreport smoke unchanged\n');
      expect(w.fsLog.filter(isWriteOp)).toEqual([]);
      expect(w.mem.list(EVAL_DIR).map((n) => [n, w.mem.readText(`${EVAL_DIR}/${n}`)])).toEqual(
        snap,
      );
    }
  });
  it('磁盘上已有同名但字节不同的报告 -> report_exists_mismatch(退出码 3),不删不覆盖(复用 b-1 的守卫)', async () => {
    const w = await world();
    await w.run(WRITE);
    const name = w.mem.list(EVAL_DIR).find((n) => n.startsWith('estimate-smoke-')) as string;
    const file = `${EVAL_DIR}/${name}`;
    w.mem.flipByte(file, 5);
    const tampered = w.mem.readBytes(file);
    w.fsLog.length = 0;
    const r = await w.run(WRITE);
    expect(r.code).toBe(3);
    expect(r.err).toContain('report_exists_mismatch');
    expect(Buffer.from(w.mem.readBytes(file)).equals(Buffer.from(tampered))).toBe(true);
  });
});

describe('P18:端到端 -- 只换协议 / 只换对集 / 只换模型 -> 两个计划摘要都变', () => {
  it('对照基线;换协议、换模型、换对集各自改变摘要;wire_version 在计划里(M-SYNBATCH-PLAN-WIRE)', async () => {
    const base = await digestsOf(await world());
    expect(await digestsOf(await world())).toEqual(base);
    const proto = await digestsOf(await world({ proto: true }));
    expect(proto[0]).not.toBe(base[0]);
    expect(proto[1]).not.toBe(base[1]);
    const w2 = await estimateWorld();
    w2.mem.overwrite(CONFIG_PATH, realYaml(w2.s).replace('verify: m-v', 'verify: m-v2'));
    putPairs(w2);
    const model = await digestsOf(w2);
    expect(model[0]).not.toBe(base[0]);
    expect(model[1]).not.toBe(base[1]);
    // 只换对集:去掉某一对的一个字符串内容(规模不变:替换文本而非删对)
    const pairs = JSON.parse(dec('pairs.json')) as Array<{ chunk_text: string; quote: string }>;
    const edited = pairs.map((p, i) =>
      i === 0 ? { ...p, chunk_text: `${p.chunk_text} extra`, quote: p.quote } : p,
    );
    const set = await digestsOf(await world({ pairs: edited }));
    expect(set[0]).not.toBe(base[0]);
    expect(set[1]).not.toBe(base[1]);
    // 计划里的 wire_version 字段本身不同(摘要差异来自它,而非别处)
    const wa = await world();
    await wa.run(WRITE);
    const wb = await world({ proto: true });
    await wb.run(WRITE);
    expect(plansOf(wb).q.wire_version).not.toBe(plansOf(wa).q.wire_version);
  });
});

describe('拒绝路径(零写入、零工厂、零 env)', () => {
  it('非 real 配置带 --estimate -> E_REFUSED{judge_estimate_real_only}(退出码 3)', async () => {
    const e = cliEnv();
    // 夹具配置必须先落盘并通过配置校验:否则退出码 2(配置错)掩盖真正要测的拒绝
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await e.run(['eval-judge', '--estimate', '--config', FIXTURE_CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REFUSED');
    expect(r.err).toContain('judge_estimate_real_only');
    expect(r.out).toBe('');
  });
  it('real 配置(无合成批块)的非估算 eval-judge 恒拒 synth_unconfigured(M-WIRE-NONEST-REAL;§19.26-w6 订正自 cli_not_wired,仍退出码 3、零写入、零 env);带 --write-report 而无 --estimate -> 参数错,在读配置之前', async () => {
    const w = await world({ protected: true });
    const r = await w.run(['eval-judge', '--config', CONFIG_PATH]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('synth_unconfigured');
    expect(r.err).not.toContain('cli_not_wired');
    expectInert(w);
    const w2 = await world();
    w2.fsLog.length = 0;
    const r2 = await w2.run(['eval-judge', '--write-report', '--config', CONFIG_PATH]);
    expect(r2.code).toBe(2);
    expect(r2.err).toContain('write_report_requires_estimate');
    expect(w2.fsLog).toEqual([]);
    const r3 = await w2.run(['eval-judge', '--estimate', '--bogus', '--config', CONFIG_PATH]);
    expect(r3.code).toBe(2);
    expect(r3.err).toContain('unexpected_argument');
  });
  it.each([
    ['密钥变量占用 pin 名', { keyEnv: 'KW_REAL_PIN_OWNER_GRANT' }],
    ['密钥变量与配置路径变量同名', { keyEnv: 'KW_CONFIG' }],
    ['端点变量占用 pin 名', { endpointEnv: 'KW_REAL_PIN_LOCK' }],
    ['端点与密钥变量同名', { endpointEnv: 'KW_SAME', keyEnv: 'KW_SAME' }],
  ])(
    'env 名冲突(%s)-> E_CONFIG{aliases_key}(退出码 2),不写盘(M-SYNBATCH-NAME-CLASH)',
    async (_n, yaml) => {
      const w = await world({ yaml });
      const r = await w.run(WRITE);
      expect(r.code).toBe(2);
      expect(code(r.err)).toBe('E_CONFIG');
      expect(r.err).toContain('aliases_key');
      expectInert(w);
      expect(evalListing(w)).toEqual([]);
    },
  );
  it('对集缺失 / 篡改 -> E_EVAL_JUDGE_PAIRS,不写盘', async () => {
    const w = await world();
    w.mem.removeTree('/fx/judge-quality/pairs.json');
    const r = await w.run(WRITE);
    expect(code(r.err)).toBe('E_EVAL_JUDGE_PAIRS');
    expectInert(w);
    expect(evalListing(w)).toEqual([]);
    const w2 = await world();
    w2.mem.flipByte('/fx/judge-quality/pairs.json', 3);
    const r2 = await w2.run(WRITE);
    expect(code(r2.err)).toBe('E_EVAL_JUDGE_PAIRS');
    expect(evalListing(w2)).toEqual([]);
  });
  it('输出不含路径 / 变量名 / 对集正文', async () => {
    const w = await world({ synth: true });
    const r = await w.run(WRITE);
    const pairs = JSON.parse(dec('pairs.json')) as Array<{ chunk_text: string }>;
    for (const bad of [
      '/safe',
      '/data',
      '/fx',
      'KW_TEST',
      canonicalJson(pairs[0]?.chunk_text).slice(1, 20),
    ])
      expect(r.out.includes(bad) || r.err.includes(bad), bad).toBe(false);
  });
});
