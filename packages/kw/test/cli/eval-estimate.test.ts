import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { parseArgs } from '../../src/cli/args.js';
import { estimateRealEval } from '../../src/cli/real-eval-estimate.js';
import type { EstimateEnv } from '../../src/cli/real-estimate.js';
import { httpWireVersion } from '../../src/adapters/codecs.js';
import { wireInputUpperBound } from '../../src/adapters/wire-bound.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { estimateAnswerControl, estimateAnswerWiki } from '../../src/eval/answer-estimate.js';
import {
  ANSWER_FIXED_USER_CHARS,
  ANSWER_MAX_OUTPUT_BYTES,
  ANSWER_PER_ROUND_FRAMING_CHARS,
  ANSWER_SYSTEM_CONTROL,
  ANSWER_SYSTEM_WIKI,
} from '../../src/eval/answer-prompt.js';
import { buildFreezeV2 } from '../../src/eval/freeze.js';
import { readOnlyFsOf } from '../../src/fs/read-only.js';
import { KwError } from '../../src/ports/errors.js';
import { renderEstimateReport } from '../../src/realcorpus/estimate-report.js';
import { buildPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type { EvalPlan } from '../../src/realcorpus/run-plan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';
import { holds } from '../helpers/prop.js';
import {
  DATA_DIR,
  estimateWorld,
  isWriteOp,
  LEDGER_FILE,
  PROTECTED_FILES,
  realYaml,
} from '../helpers/real-estimate-env.js';
import type { World, YamlOpts } from '../helpers/real-estimate-env.js';
import { CONFIG_PATH, CTL, GOOD_THRESHOLDS, goodQuestions } from '../real-corpus/env.js';
import type { EvalOpts } from '../real-corpus/env.js';

/**
 * KW5 S5.2b-2(CONTRACT §19.22):`kw eval --estimate [--write-report]`(real)。
 * 全部离线:内存文件系统、合成语料与题集、真 YAML 走真实 `readConfig`;探针沿用 S5.3b-1 的世界(env 哨兵 / fs 录制 / 工厂与 fetch 计数)。
 */
afterEach(() => vi.restoreAllMocks());

const EVAL_DIR = `${DATA_DIR}/eval`;
const Q = `${CTL}/eval/questions.json`;
const LOCK = `${CTL}/eval/EVAL.lock.json`;
const DIG = `${CTL}/eval/EVAL.lock.sha256`;
const CTRL = `${CTL}/eval/control-script.json`;
const BUILD_ARGV = ['build', '--estimate', '--write-report', '--config', CONFIG_PATH, '--json'];
const BUILD_NAME = /^estimate-build-([0-9a-f]{64})\.json$/;
const EVAL_NAME = /^estimate-eval-([0-9a-f]{64})\.json$/;
const ANSWER = 'm-x';
const HEX = (c: string): string => c.repeat(64);
const code = (e: string): string => /^error: (\S+)/.exec(e)?.[1] ?? 'NONE';

/** 在 `realYaml` 上注入重试次数与答题模型(替换必须真的发生,否则用例静默失效)。 */
const evalYaml = (
  w: World,
  y: YamlOpts | undefined,
  answer: string | null,
  retry: number,
): string => {
  const a = realYaml(w.s, y);
  const b = a.replace('  params:\n', `  retry:\n    max_attempts: ${retry}\n  params:\n`);
  expect(b).not.toBe(a);
  if (answer === null) return b;
  const c = b.replace('    curate: m-c\n', `    curate: m-c\n    answer: ${answer}\n`);
  expect(c).not.toBe(b);
  return c;
};

type EW = {
  w: World;
  buildSha: string;
  argv(extra?: string[], sha?: string): string[];
};

async function evalWorld(
  o: {
    yaml?: YamlOpts;
    seal?: EvalOpts;
    answer?: string | null;
    retry?: number;
    protectedPresent?: boolean;
  } = {},
): Promise<EW> {
  const w = await estimateWorld({
    ...(o.yaml !== undefined ? { yaml: o.yaml } : {}),
    ...(o.protectedPresent !== undefined ? { protectedPresent: o.protectedPresent } : {}),
  });
  w.s.sealEval(o.seal);
  w.mem.overwrite(
    CONFIG_PATH,
    evalYaml(w, o.yaml, o.answer === undefined ? ANSWER : o.answer, o.retry ?? 3),
  );
  const r = await w.run(BUILD_ARGV);
  expect(r.code, r.err).toBe(0);
  const hit = w.mem.list(EVAL_DIR).filter((n) => BUILD_NAME.test(n));
  expect(hit.length).toBe(1);
  const buildSha = (BUILD_NAME.exec(hit[0] as string) as RegExpExecArray)[1] as string;
  w.fsLog.length = 0;
  w.envLog.gets.length = 0;
  return {
    w,
    buildSha,
    argv: (extra = [], sha = buildSha) => [
      'eval',
      '--estimate',
      '--config',
      CONFIG_PATH,
      '--questions',
      Q,
      '--eval-lock',
      LOCK,
      '--eval-lock-sha256',
      DIG,
      '--build-plan-sha256',
      sha,
      ...extra,
      '--json',
    ],
  };
}

/** 换配置(预算数值 / 变量名等):保持答题模型与重试;在 build 报告落盘之后才换,所以 build 估算不受影响。 */
const reconfig = (e: EW, y: YamlOpts): void =>
  e.w.mem.overwrite(CONFIG_PATH, evalYaml(e.w, y, ANSWER, 3));

const evalReportFile = (w: World): string => {
  const hit = w.mem.list(EVAL_DIR).filter((n) => EVAL_NAME.test(n));
  expect(hit.length, `eval 目录条目:${w.mem.list(EVAL_DIR).join(',')}`).toBe(1);
  return `${EVAL_DIR}/${hit[0] as string}`;
};
type EvalReport = {
  kw_estimate_report: number;
  kind: string;
  plan_sha256: string;
  plan: EvalPlan;
  required: { min_eval_max_tokens: number; per_attempt_max_tokens: number };
  note: string;
};
const readEvalReport = (w: World): EvalReport =>
  JSON.parse(w.mem.readText(evalReportFile(w))) as EvalReport;
const buildReportFile = (e: EW): string => `${EVAL_DIR}/estimate-build-${e.buildSha}.json`;

const S_KEYS = [
  'answer_control_tokens',
  'answer_wiki_tokens',
  'attempts_k',
  'build_plan_sha256',
  'endpoint_facts',
  'estimate_scope',
  'eval_plan_sha256',
  'note',
  'over',
  'per_attempt_tokens',
  'public_exception_note',
  'rounds',
  'sample_size',
  'worst_per_attempt_tokens',
  'worst_total_tokens',
];

/** 独立算法核对:同一批输入,用真实重试次数直接估算(估算函数里重试是线性因子),与计划里「单次 × 重试 × k」比。 */
async function independentTotals(
  w: World,
  retry: number,
  names: { answer?: string; withAnswer?: boolean } = {},
): Promise<{ wiki: number; control: number; count: number; qmax: number }> {
  const cfg = await w.loadCfg();
  const wire = httpWireVersion('gateway', cfg.model.protocol);
  const models = [
    'm-e',
    'm-v',
    'm-c',
    ...(names.withAnswer === false ? [] : [names.answer ?? ANSWER]),
  ];
  const qs = goodQuestions();
  const qmax = Math.max(...qs.map((q) => q.question.length));
  const mk = (system: string): Parameters<typeof estimateAnswerWiki>[0] => ({
    bound: (r) => wireInputUpperBound(wire, models, r),
    system,
    question_count: qs.length,
    question_max_chars: qmax,
    fixed_user_chars: ANSWER_FIXED_USER_CHARS,
    max_tool_calls: 8,
    max_read_chars: 1000,
    output_cap_tokens: 512,
    output_max_bytes: ANSWER_MAX_OUTPUT_BYTES,
    per_round_framing_chars: ANSWER_PER_ROUND_FRAMING_CHARS,
    retry_max_attempts: retry,
    limits: {
      call_max_tokens: 1_000_000,
      eval_max_tokens: Number.MAX_SAFE_INTEGER,
      daily_max_tokens: Number.MAX_SAFE_INTEGER,
      today_charged: 0,
    },
  });
  return {
    wiki: estimateAnswerWiki(mk(ANSWER_SYSTEM_WIKI)).tokens,
    control: estimateAnswerControl(mk(ANSWER_SYSTEM_CONTROL)).tokens,
    count: qs.length,
    qmax,
  };
}

describe('写路径:首次落盘', () => {
  it('退出码 0;stdout 键集精确;stderr 恰一行 `report written`;文件 0600;报告键集 / 数值自洽且 build 绑定成立', async () => {
    const e = await evalWorld();
    const w = e.w;
    const r = await w.run(e.argv(['--write-report']));
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report written\n');
    expect(Object.keys(w.fields()).sort()).toEqual(S_KEYS);
    const file = evalReportFile(w);
    expect(w.mem.modeOf(file) & 0o777).toBe(0o600);
    const rep = readEvalReport(w);
    expect(Object.keys(rep).sort()).toEqual([
      'kind',
      'kw_estimate_report',
      'note',
      'plan',
      'plan_sha256',
      'required',
    ]);
    expect(rep.kw_estimate_report).toBe(1);
    expect(rep.kind).toBe('eval');
    expect(rep.note).toBe('not_a_budget_confirmation');
    expect(file.endsWith(`estimate-eval-${rep.plan_sha256}.json`)).toBe(true);
    expect(planDigest(rep.plan)).toBe(rep.plan_sha256);
    // P7:eval 计划绑定的 build 摘要 = 读到的 build 报告文件名摘要 = build 估算的 plan_sha256
    expect(rep.plan.build_plan_sha256).toBe(e.buildSha);
    const build = JSON.parse(w.mem.readText(buildReportFile(e))) as { plan_sha256: string };
    expect(build.plan_sha256).toBe(e.buildSha);
    expect(rep.plan.eval_lock_sha256).toBe(w.s.evalLockSha);
    expect(rep.plan.answer_model).toBe(ANSWER);
    expect(rep.plan.arms).toEqual({
      model_id: ANSWER,
      budget: { max_tool_calls: 8, max_read_chars: 1000 },
    });
    expect(rep.plan.sample_size).toBe(11);
    expect(rep.plan.rounds).toBe(9);
    expect(rep.plan.retry_max_attempts).toBe(3);
    expect(rep.plan.tokens.judge).toBe(0);
    // P6:k 是契约常量 3;worst_total = worst_per_attempt × 3;worst_per_attempt = per_attempt × retry
    expect(rep.plan.attempts_k).toBe(3);
    const t = rep.plan.tokens;
    expect(t.per_attempt).toBe(t.answer_wiki + t.answer_control);
    expect(t.worst_per_attempt).toBe(t.per_attempt * 3);
    expect(t.worst_total).toBe(t.worst_per_attempt * 3);
    expect(rep.required).toEqual({
      min_eval_max_tokens: t.worst_total,
      per_attempt_max_tokens: t.worst_per_attempt,
    });
    // 与独立算法一致:用真实重试次数直接估算两臂,和 = worst_per_attempt
    const ind = await independentTotals(w, 3);
    expect(t.worst_per_attempt).toBe(ind.wiki + ind.control);
    const f = w.fields();
    expect(f['worst_per_attempt_tokens']).toBe(t.worst_per_attempt);
    expect(f['worst_total_tokens']).toBe(t.worst_total);
    expect(f['eval_plan_sha256']).toBe(rep.plan_sha256);
    expect(f['estimate_scope']).toBe('eval');
    // 目录里只有 build 与 eval 两份报告,无临时残留
    expect(w.mem.list(EVAL_DIR).length).toBe(2);
  });
  it('重试乘数:retry_max_attempts 取 1 与 5,单次两臂数值相同、worst 按重试线性放大', async () => {
    const seen: number[] = [];
    for (const k of [1, 5]) {
      const e = await evalWorld({ retry: k });
      const r = await e.w.run(e.argv(['--write-report']));
      expect(r.code, r.err).toBe(0);
      const t = readEvalReport(e.w).plan.tokens;
      expect(t.worst_per_attempt).toBe(t.per_attempt * k);
      const ind = await independentTotals(e.w, k);
      expect(t.worst_per_attempt).toBe(ind.wiki + ind.control);
      seen.push(t.per_attempt);
    }
    expect(seen[0]).toBe(seen[1]);
  });
  it('答题模型名并入上界模型表:名字明显长于三个角色名时,上界严格变大,且等于按最长答题名的独立复算', async () => {
    // 运行时拼装(避开 A10 的长串形状):73 字符，明显长于三个角色名
    const LONG = ['answer', 'model', 'x'.repeat(60)].join('-');
    const base = await evalWorld();
    const rb = await base.w.run(base.argv(['--write-report']));
    expect(rb.code, rb.err).toBe(0);
    const long = await evalWorld({ answer: LONG, seal: { armsModel: LONG } });
    const rl = await long.w.run(long.argv(['--write-report']));
    expect(rl.code, rl.err).toBe(0);
    const tb = readEvalReport(base.w).plan.tokens;
    const tl = readEvalReport(long.w).plan.tokens;
    expect(readEvalReport(long.w).plan.answer_model).toBe(LONG);
    expect(tl.worst_per_attempt).toBeGreaterThan(tb.worst_per_attempt);
    const ind = await independentTotals(long.w, 3, { answer: LONG });
    expect(tl.worst_per_attempt).toBe(ind.wiki + ind.control);
    const noAnswer = await independentTotals(long.w, 3, { withAnswer: false });
    expect(tl.worst_per_attempt).toBeGreaterThan(noAnswer.wiki + noAnswer.control);
  });
  it('build 估算与答题模型无关(§19.26-c6):配置里没有 / 有 / 有超长的 models.answer,build 计划摘要逐字节相同', async () => {
    const LONG = ['answer', 'model', 'x'.repeat(60)].join('-');
    const seen: string[] = [];
    for (const answer of [null, ANSWER, LONG]) seen.push((await evalWorld({ answer })).buildSha);
    expect(new Set(seen).size).toBe(1);
  });
  it('超限(退出码 4)时报告照样落盘;over 只含 call', async () => {
    const e = await evalWorld();
    reconfig(e, { call: 512 });
    const r = await e.w.run(e.argv(['--write-report']));
    expect(r.code, r.err).toBe(4);
    expect(r.err).toBe('report written\n');
    expect(e.w.fields()['over']).toEqual({ call: true });
    expect(readEvalReport(e.w).plan.tokens.worst_total).toBeGreaterThan(512);
  });
  it('报告内容不含路径 / 题集文本 / 预算数值与超限判定 / 时间戳', async () => {
    const e = await evalWorld();
    await e.w.run(e.argv(['--write-report']));
    const t = e.w.mem.readText(evalReportFile(e.w));
    for (const bad of ['/safe', '/data', '/store', 'limits', 'over', 'daily', '合成问题', 'm-e'])
      expect(t.includes(bad), bad).toBe(false);
    expect(/\d{4}-\d\d-\d\dT\d\d:/.test(t)).toBe(false);
  });
});

describe('P3:幂等与默认零写入', () => {
  it('不带 --write-report:零写入,eval 目录不新增条目,stderr 空;stdout 与带旗标时逐字节相同', async () => {
    const a = await evalWorld();
    const ra = await a.w.run(a.argv());
    // MUTATION-ANCHOR: M-EVALEST-DEFAULT-ZERO-WRITE(不带旗标也写 -> 写类调用 / eval 目录条目出现)
    expect(ra.code, ra.err).toBe(0);
    expect(ra.err).toBe('');
    expect(a.w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(a.w.mem.list(EVAL_DIR).filter((n) => EVAL_NAME.test(n))).toEqual([]);
    const b = await evalWorld();
    const rb = await b.w.run(b.argv(['--write-report']));
    expect(rb.out).toBe(ra.out);
  });
  it('同输入第二次:零写入、`report unchanged`、字节不变', async () => {
    const e = await evalWorld();
    await e.w.run(e.argv(['--write-report']));
    const file = evalReportFile(e.w);
    const before = e.w.mem.readBytes(file);
    e.w.fsLog.length = 0;
    const r = await e.w.run(e.argv(['--write-report']));
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report unchanged\n');
    expect(e.w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(Buffer.from(e.w.mem.readBytes(file)).equals(Buffer.from(before))).toBe(true);
  });
  it('改配置里的 call / build / daily 预算数值后重跑:报告字节不变、零写入、不冲突', async () => {
    const e = await evalWorld();
    await e.w.run(e.argv(['--write-report']));
    const file = evalReportFile(e.w);
    const before = e.w.mem.readBytes(file);
    for (const y of [{ build: 40_000_000 }, { call: 900_000 }, { daily: 200_000_000 }]) {
      reconfig(e, y);
      e.w.fsLog.length = 0;
      const r = await e.w.run(e.argv(['--write-report']));
      // MUTATION-ANCHOR: M-EVALEST-REPORT-LIMITS-OUT(limits / over 入报告 -> 此处 report_exists_mismatch)
      expect(r.code, r.err).toBe(0);
      expect(r.err).toBe('report unchanged\n');
      expect(e.w.fsLog.filter(isWriteOp)).toEqual([]);
      expect(Buffer.from(e.w.mem.readBytes(file)).equals(Buffer.from(before))).toBe(true);
    }
  });
  it('属性:任意单字节篡改磁盘上的 eval 报告 -> report_exists_mismatch(退出码 3),磁盘字节不变、零写入', async () => {
    const probe = await evalWorld();
    await probe.w.run(probe.argv(['--write-report']));
    const len = probe.w.mem.readBytes(evalReportFile(probe.w)).length;
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: len - 1 }), async (at) => {
        const e = await evalWorld();
        await e.w.run(e.argv(['--write-report']));
        const file = evalReportFile(e.w);
        e.w.mem.flipByte(file, at);
        const tampered = e.w.mem.readBytes(file);
        e.w.fsLog.length = 0;
        const r = await e.w.run(e.argv(['--write-report']));
        expect(r.code).toBe(3);
        expect(r.err).toContain('report_exists_mismatch');
        expect(Buffer.from(e.w.mem.readBytes(file)).equals(Buffer.from(tampered))).toBe(true);
        expect(e.w.fsLog.filter(isWriteOp)).toEqual([]);
      }),
      { numRuns: 8 },
    );
  });
});

describe('零读取矩阵(M-EVALEST-ZERO-READ)', () => {
  it('只读 KW_REAL_PIN_LOCK;不碰 grant / 验收 / 预算 / 质量报告 / 控制脚本 / 账本;不枚举 data_dir;无工厂 / 网络;打开了锁 / 摘要 / 题集 / build 报告', async () => {
    const e = await evalWorld({ protectedPresent: true });
    const w = e.w;
    const r = await w.run(e.argv());
    expect(r.code, r.err).toBe(0);
    expect(w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(w.envLog.violations).toEqual([]);
    expect(w.factories).toEqual([]);
    expect(w.fetchCalls()).toBe(0);
    const touched = new Set(w.fsLog.map((o) => o.path));
    for (const p of [...PROTECTED_FILES, CTRL, LEDGER_FILE, `${DATA_DIR}/ledger`])
      expect(touched.has(p), p).toBe(false);
    expect(
      w.fsLog.filter((o) => o.op === 'opendir' && (o.path ?? '').startsWith(DATA_DIR)),
    ).toEqual([]);
    const opened = new Set(w.fsLog.filter((o) => o.op === 'open').map((o) => o.path));
    for (const p of [LOCK, DIG, Q, `${EVAL_DIR}/estimate-build-${e.buildSha}.json`])
      expect(opened.has(p), p).toBe(true);
    // 读模式之外没有任何写类 fs 调用
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
  });
  it('输入路径指向受控记录(grant)-> control_in_root,该文件从未被触碰', async () => {
    const e = await evalWorld({ protectedPresent: true });
    const grant = `${CTL}/grant.json`;
    const argv = e.argv().map((a) => (a === Q ? grant : a));
    const r = await e.w.run(argv);
    expect(r.code).toBe(3);
    expect(code(r.err)).toBe('E_REAL_CORPUS_GATE');
    expect(r.err).toContain('control_in_root');
    // MUTATION-ANCHOR: M-EVALEST-INPUT-NOT-PROTECTED(去掉该检查 -> grant 被当题集打开)
    expect(e.w.fsLog.some((o) => o.path === grant)).toBe(false);
    expect(r.out).toBe('');
  });
});

describe('旗标规则', () => {
  it('缺 --build-plan-sha256 / 非 64 位小写 hex -> build_plan_required(退出码 3),在读配置与 env 之前', async () => {
    const e = await evalWorld();
    const noSha = e
      .argv()
      .filter((a, i, all) => a !== '--build-plan-sha256' && all[i - 1] !== '--build-plan-sha256');
    for (const argv of [
      noSha,
      e.argv([], HEX('A')),
      e.argv([], 'a'.repeat(63)),
      e.argv([], 'a'.repeat(65)),
      e.argv([], 'g'.repeat(64)),
      e.argv([], ''),
    ]) {
      e.w.fsLog.length = 0;
      const r = await e.w.run(argv);
      // MUTATION-ANCHOR: M-EVALEST-BUILD-PLAN-REQUIRED(缺 / 形状错仍放行 -> 此处红)
      expect(r.code, argv.join(' ')).toBe(3);
      expect(code(r.err)).toBe('E_REFUSED');
      expect(r.err).toContain('build_plan_required');
      expect(e.w.fsLog).toEqual([]);
      expect(e.w.envLog.gets).toEqual([]);
      expect(r.out).toBe('');
    }
  });
  it.each(['--control-script', '--eval-max-tokens', '--out'])(
    '带 %s -> estimate_flag_clash(退出码 3),不读配置',
    async (flag) => {
      const e = await evalWorld();
      e.w.fsLog.length = 0;
      const r = await e.w.run(e.argv([flag, flag === '--eval-max-tokens' ? '5' : CTRL]));
      expect(r.code).toBe(3);
      expect(r.err).toContain('estimate_flag_clash');
      expect(e.w.fsLog).toEqual([]);
      expect(r.out).toBe('');
    },
  );
  it.each(['--questions', '--eval-lock', '--eval-lock-sha256', '--config'])(
    '缺 %s -> eval_args_missing(退出码 3),不读配置、无输出',
    async (flag) => {
      const e = await evalWorld();
      const argv = e.argv().filter((a, i, all) => a !== flag && all[i - 1] !== flag);
      const r = await e.w.run(argv);
      expect(r.code).toBe(3);
      expect(r.err).toContain('eval_args_missing');
      expect(r.out).toBe('');
      expect(e.w.fsLog).toEqual([]);
    },
  );
  it('参数解析:--write-report / --build-plan-sha256 不带 --estimate -> 参数错(退出码 2);带 --estimate 解析成功;老形态默认值不变', async () => {
    const e = await evalWorld();
    for (const extra of [['--write-report'], ['--build-plan-sha256', HEX('a')]]) {
      const argv = ['eval', '--config', CONFIG_PATH, ...extra];
      expect(() => parseArgs(argv)).toThrow(KwError);
      e.w.fsLog.length = 0;
      const r = await e.w.run(argv);
      expect(r.code).toBe(2);
      expect(e.w.fsLog).toEqual([]);
    }
    expect(
      parseArgs(['eval', '--estimate', '--write-report', '--build-plan-sha256', HEX('a')]).command,
    ).toMatchObject({ estimate: true, writeReport: true, buildPlanSha256: HEX('a') });
    // 老形态(不带新旗标):三个新字段取默认,其余字段不变
    expect(
      parseArgs(['eval', '--questions', '/q', '--eval-max-tokens', '5']).command,
    ).toMatchObject({
      cmd: 'eval',
      questions: '/q',
      evalMaxTokens: '5',
      estimate: false,
      writeReport: false,
      buildPlanSha256: undefined,
    });
  });
  it('非 real 配置带 --estimate -> E_REFUSED eval_estimate_real_only(退出码 3),无任何落盘', async () => {
    const env = cliEnv();
    expect((await env.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const argv = [
      'eval',
      '--estimate',
      '--write-report',
      '--config',
      CONFIG,
      '--questions',
      '/q.json',
      '--eval-lock',
      '/l.json',
      '--eval-lock-sha256',
      '/l.sha256',
      '--build-plan-sha256',
      HEX('a'),
    ];
    const r = await env.run(argv);
    expect(r.code).toBe(3);
    expect(r.err).toContain('eval_estimate_real_only');
    expect(env.mem.walk('/').some((p) => p.includes('estimate-eval-'))).toBe(false);
  });
});

describe('P7:build 报告绑定(缺失 / 被改 / 摘要对不上 / 语料锁不同 -> 拒)', () => {
  const noEstimate = (r: { out: string }, e: EW): void => {
    expect(r.out).toBe('');
    expect(e.w.mem.list(EVAL_DIR).filter((n) => EVAL_NAME.test(n))).toEqual([]);
    expect(e.w.fsLog.filter(isWriteOp)).toEqual([]);
  };
  const reportPlan = (e: EW): Record<string, unknown> =>
    (JSON.parse(e.w.mem.readText(buildReportFile(e))) as { plan: Record<string, unknown> }).plan;
  const planWith = (e: EW, patch: Record<string, unknown>): Uint8Array => {
    const p = reportPlan(e) as unknown as Parameters<typeof buildPlanOf>[0] & {
      tokens: { extract: number; verify: number };
    };
    return renderEstimateReport(
      buildPlanOf({
        ...p,
        tokens: { extract: p.tokens.extract, verify: p.tokens.verify },
        ...patch,
      }),
    );
  };

  it('报告缺失(摘要指向不存在的文件)-> build_report_missing', async () => {
    const e = await evalWorld();
    const r = await e.w.run(e.argv(['--write-report'], HEX('e')));
    expect(r.code).toBe(3);
    expect(r.err).toContain('build_report_missing');
    noEstimate(r, e);
  });
  it('摘要指向 eval 报告(种类不同的文件名空间)-> build_report_missing', async () => {
    const e = await evalWorld();
    await e.w.run(e.argv(['--write-report']));
    const evalSha = (
      EVAL_NAME.exec(evalReportFile(e.w).split('/').pop() as string) as RegExpExecArray
    )[1] as string;
    const r = await e.w.run(e.argv([], evalSha));
    expect(r.code).toBe(3);
    expect(r.err).toContain('build_report_missing');
  });
  it('任意单字节篡改 build 报告 -> build_plan_mismatch(报告字节逐字节重渲染比对)', async () => {
    const probe = await evalWorld();
    const len = probe.w.mem.readBytes(buildReportFile(probe)).length;
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: len - 1 }), async (at) => {
        const e = await evalWorld();
        e.w.mem.flipByte(buildReportFile(e), at);
        const r = await e.w.run(e.argv(['--write-report']));
        expect(r.code).toBe(3);
        expect(r.err).toContain('build_plan_mismatch');
        noEstimate(r, e);
      }),
      { numRuns: 8 },
    );
  });
  it('plan 被改但报告自身合法(摘要与文件名对不上)-> build_plan_mismatch', async () => {
    const e = await evalWorld();
    const p = reportPlan(e) as { tokens: { extract: number } };
    e.w.mem.overwrite(
      buildReportFile(e),
      planWith(e, { tokens: { extract: p.tokens.extract + 1, verify: 1 } }),
    );
    const r = await e.w.run(e.argv(['--write-report']));
    expect(r.code).toBe(3);
    expect(r.err).toContain('build_plan_mismatch');
    noEstimate(r, e);
  });
  it('报告的 corpus_lock_sha256 与 eval 锁 / 语料锁不同(文件名与内容自洽)-> build_plan_mismatch', async () => {
    const e = await evalWorld();
    const bytes = planWith(e, { corpus_lock_sha256: HEX('c') });
    const sha = (JSON.parse(new TextDecoder().decode(bytes)) as { plan_sha256: string })
      .plan_sha256;
    e.w.mem.writeFile(`${EVAL_DIR}/estimate-build-${sha}.json`, bytes, 0o600);
    const r = await e.w.run(e.argv(['--write-report'], sha));
    expect(r.code).toBe(3);
    expect(r.err).toContain('build_plan_mismatch');
    noEstimate(r, e);
  });
  it('required / note / kind / 排版被改而 plan 不变 -> build_plan_mismatch', async () => {
    const e = await evalWorld();
    const text = e.w.mem.readText(buildReportFile(e));
    const variants = [
      text.replace(
        /"min_build_max_tokens":(\d+)/,
        (_m, n: string) => `"min_build_max_tokens":${Number(n) + 1}`,
      ),
      text.replace('not_a_budget_confirmation', 'budget_confirmed'),
      text.replace('"kind":"build"', '"kind":"eval"'),
      `${JSON.stringify(JSON.parse(text), null, 2)}\n`,
      text.trimEnd(),
      text.replace('{', '{"extra":1,'),
    ];
    for (const v of variants) {
      expect(v).not.toBe(text);
      e.w.mem.overwrite(buildReportFile(e), v);
      const r = await e.w.run(e.argv());
      expect(r.code).toBe(3);
      expect(r.err).toContain('build_plan_mismatch');
      expect(r.out).toBe('');
    }
  });
  it('报告权限宽于 0600 / 是符号链接 -> E_PATH_LEAF', async () => {
    const e = await evalWorld();
    e.w.mem.setMode(buildReportFile(e), 0o644);
    const r = await e.w.run(e.argv());
    expect(code(r.err)).toBe('E_PATH_LEAF');
    expect(r.out).toBe('');
    e.w.mem.setMode(buildReportFile(e), 0o600);
    const bytes = e.w.mem.readBytes(buildReportFile(e));
    e.w.mem.removeTree(buildReportFile(e));
    e.w.mem.writeFile(`${EVAL_DIR}/real-copy.json`, bytes, 0o600);
    e.w.mem.symlink(`${EVAL_DIR}/real-copy.json`, buildReportFile(e));
    const r2 = await e.w.run(e.argv());
    expect(code(r2.err)).toBe('E_PATH_LEAF');
    expect(r2.out).toBe('');
  });
  it('正向控制:被改后恢复原字节,估算恢复成功', async () => {
    const e = await evalWorld();
    const orig = e.w.mem.readBytes(buildReportFile(e));
    e.w.mem.flipByte(buildReportFile(e), 3);
    expect((await e.w.run(e.argv())).code).toBe(3);
    e.w.mem.overwrite(buildReportFile(e), orig);
    expect((await e.w.run(e.argv())).code).toBe(0);
  });
});

describe('题集锁核对(只验锁自身;每条各有负例)', () => {
  const forge = (e: EW, f: (o: Record<string, unknown>) => Record<string, unknown>): void => {
    const o = JSON.parse(e.w.mem.readText(LOCK)) as Record<string, unknown>;
    const bytes = utf8(`${canonicalJson(f(o))}\n`);
    e.w.mem.overwrite(LOCK, bytes);
    e.w.mem.overwrite(DIG, `${sha256Hex(bytes)}  EVAL.lock.json\n`);
  };
  const expectFreeze = async (e: EW, reason: string): Promise<void> => {
    const r = await e.w.run(e.argv(['--write-report']));
    expect(r.code, r.err).toBe(3);
    expect(code(r.err)).toBe('E_EVAL_FREEZE');
    expect(r.err).toContain(reason);
    expect(r.out).toBe('');
    expect(e.w.mem.list(EVAL_DIR).filter((n) => EVAL_NAME.test(n))).toEqual([]);
  };
  it('正向控制:合法锁通过', async () => {
    const e = await evalWorld();
    expect((await e.w.run(e.argv())).code).toBe(0);
  });
  it('draft 来源 -> questions_unconfirmed;v1 锁 -> questions_unconfirmed;未知版本 -> lock_version', async () => {
    await expectFreeze(await evalWorld({ seal: { provenance: 'draft' } }), 'questions_unconfirmed');
    const v1 = await evalWorld();
    forge(v1, (o) => {
      const rest = { ...o };
      delete rest['provenance'];
      delete rest['corpus_lock_sha256'];
      return { ...rest, kw_eval_lock: 1 };
    });
    await expectFreeze(v1, 'questions_unconfirmed');
    const v3 = await evalWorld();
    forge(v3, (o) => ({ ...o, kw_eval_lock: 3 }));
    await expectFreeze(v3, 'lock_version');
  });
  it('门槛含 null -> threshold_unset;种类下限 / 样本下限不满足 -> kind_empty / sample_floor', async () => {
    const t = await evalWorld();
    forge(t, (o) => ({
      ...o,
      thresholds: { ...(o['thresholds'] as object), answer_rate_min: null },
    }));
    await expectFreeze(t, 'threshold_unset');
    const k = await evalWorld();
    forge(k, (o) => ({ ...o, kinds: { answer: 8, refuse: 0, conflict: 3 } }));
    await expectFreeze(k, 'kind_empty');
    const s = await evalWorld();
    forge(s, (o) => ({ ...o, sample_size: 9 }));
    await expectFreeze(s, 'sample_floor');
  });
  it('锁里的 corpus_lock_sha256 不是已验证的语料锁 -> corpus_lock_mismatch', async () => {
    await expectFreeze(
      await evalWorld({ seal: { corpusLockSha256: HEX('d') } }),
      'corpus_lock_mismatch',
    );
  });
  it('锁摘要文件对不上 -> lock_digest;题集字节被改 -> questions_digest;锁里 sample_size 与题数不等 -> sample_size_mismatch', async () => {
    const d = await evalWorld();
    d.w.mem.overwrite(DIG, `${HEX('a')}  EVAL.lock.json\n`);
    await expectFreeze(d, 'lock_digest');
    const q = await evalWorld();
    q.w.mem.flipByte(Q, 5);
    await expectFreeze(q, 'questions_digest');
    const n = await evalWorld();
    forge(n, (o) => ({ ...o, sample_size: 12 }));
    await expectFreeze(n, 'sample_size_mismatch');
  });
  it('锁 / 摘要 / 题集文件缺失 -> eval_input(带 part),不读后续文件', async () => {
    for (const [p, part] of [
      [LOCK, 'lock_missing'],
      [DIG, 'lock_digest_missing'],
      [Q, 'questions_missing'],
    ] as const) {
      const e = await evalWorld();
      e.w.mem.removeTree(p);
      const r = await e.w.run(e.argv());
      expect(r.code).toBe(3);
      expect(code(r.err)).toBe('E_REAL_CORPUS_GATE');
      expect(r.err).toContain('eval_input');
      expect(r.err).toContain(part);
      expect(r.out).toBe('');
    }
  });
  it('答题模型:配置缺 -> E_CONFIG_HALF;与锁声明的两臂模型不同 -> E_EVAL_ARMS(仍在任何写之前)', async () => {
    const miss = await evalWorld({ answer: null });
    const r1 = await miss.w.run(miss.argv(['--write-report']));
    expect(code(r1.err)).toBe('E_CONFIG_HALF');
    const diff = await evalWorld({ answer: 'other-model' });
    const r2 = await diff.w.run(diff.argv(['--write-report']));
    expect(code(r2.err)).toBe('E_EVAL_ARMS');
    for (const e of [miss, diff])
      expect(e.w.mem.list(EVAL_DIR).filter((n) => EVAL_NAME.test(n))).toEqual([]);
  });
});

describe('P5:投影金丝雀(标准答案 / 事实键 / 来源引用 / 问题文本从不出现在任何输出)', () => {
  const kf = ['fact', 'key'].join('_');
  const sealCanary = (w: World, tag: string): void => {
    const kinds = [
      ...Array.from({ length: 7 }, () => 'answer'),
      ...Array.from({ length: 3 }, () => 'refuse'),
      ...Array.from({ length: 2 }, () => 'conflict'),
    ];
    const qBytes = utf8(
      JSON.stringify({
        questions: kinds.map((kind, i) => ({
          id: `i${i}`,
          question: `q${tag}${i}`.padEnd(10 + i, 'x'),
          expect:
            kind === 'answer' ? { kind, [kf]: `${tag}-f${i}`, value: `${tag}-v${i}` } : { kind },
          source_ref: `${tag}-s${i}`,
        })),
      }),
    );
    const corpus = new Map<string, string>();
    for (const p of KW5_WHITELIST_V1) corpus.set(p, w.mem.readText(`${OUT}/corpus/${p}`));
    const built = buildFreezeV2({
      questionsBytes: qBytes,
      corpus,
      controlScriptBytes: utf8('{"script":[]}'),
      thresholds: GOOD_THRESHOLDS,
      arms: { model_id: ANSWER, budget: { max_read_chars: 1000, max_tool_calls: 8 } },
      provenance: 'owner_confirmed_real',
      corpusLockSha256: w.s.lockSha,
    });
    w.mem.overwrite(LOCK, built.lockBytes);
    w.mem.overwrite(DIG, built.lockDigestFile);
    w.mem.overwrite(Q, qBytes);
  };
  it('属性:任意合成金丝雀,stdout / stderr / 落盘报告 / 错误输出中出现 0 次;计划里的题集数据只有题数', async () => {
    await holds(
      fc.asyncProperty(fc.stringMatching(/^[0-9a-f]{12,16}$/), async (tag) => {
        const e = await evalWorld();
        sealCanary(e.w, tag);
        const r = await e.w.run(e.argv(['--write-report']));
        expect(r.code, r.err).toBe(0);
        const all = [r.out, r.err, e.w.mem.readText(evalReportFile(e.w))].join('\n');
        // MUTATION-ANCHOR: M-EVALEST-PROJECTION(估算读到 expect / source_ref / 问题文本并带出 -> 金丝雀红)
        expect(all.includes(tag)).toBe(false);
        expect(readEvalReport(e.w).plan.sample_size).toBe(12);
        // 错误路径:篡改题集 -> 错误输出同样不含金丝雀
        e.w.mem.flipByte(Q, 40);
        const bad = await e.w.run(e.argv());
        expect(bad.code).toBe(3);
        expect([bad.out, bad.err].join('\n').includes(tag)).toBe(false);
      }),
      { numRuns: 4 },
    );
  });
  it('估算输入的最长问题字符数 = 题集里最长问题(最长一道决定上界):加长最长问题 -> 数值单调增', async () => {
    const small = await evalWorld();
    sealCanary(small.w, 'aaaaaaaaaaaa');
    const r1 = await small.w.run(small.argv());
    const big = await evalWorld();
    sealCanary(big.w, 'aaaaaaaaaaaa');
    const o = JSON.parse(big.w.mem.readText(Q)) as { questions: Array<{ question: string }> };
    (o.questions[0] as { question: string }).question = 'y'.repeat(400);
    const bytes = utf8(JSON.stringify(o));
    const lock = JSON.parse(big.w.mem.readText(LOCK)) as Record<string, unknown>;
    lock['questions_sha256'] = sha256Hex(bytes);
    const lb = utf8(`${canonicalJson(lock)}\n`);
    big.w.mem.overwrite(Q, bytes);
    big.w.mem.overwrite(LOCK, lb);
    big.w.mem.overwrite(DIG, `${sha256Hex(lb)}  EVAL.lock.json\n`);
    const r2 = await big.w.run(big.argv());
    expect(r1.code, r1.err).toBe(0);
    expect(r2.code, r2.err).toBe(0);
    expect(Number(big.w.fields()['worst_total_tokens'])).toBeGreaterThan(
      Number(small.w.fields()['worst_total_tokens']),
    );
  });
});

describe('估算入口能力面(写端口不是入口能力)', () => {
  const directEnv = (w: World): EstimateEnv => ({
    fs: readOnlyFsOf(w.host.fs),
    clock: w.host.clock,
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    lockPin: w.s.pins.lock,
  });
  const args = (e: EW): Parameters<typeof estimateRealEval>[3] => ({
    evalLock: LOCK,
    evalLockSha256: DIG,
    questions: Q,
    buildPlanSha256: e.buildSha,
  });
  it('入口对象多一个 sink 键 -> E_INTERNAL estimate_env;写端口只能走独立的末位参数;不带写端口不出现 report 字段', async () => {
    const e = await evalWorld();
    const cfg = await e.w.loadCfg();
    const sink = { commit: vi.fn(() => Promise.resolve({ written: true })) };
    await expect(
      estimateRealEval(
        { ...directEnv(e.w), sink } as unknown as EstimateEnv,
        cfg,
        CONFIG_PATH,
        args(e),
      ),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(sink.commit).not.toHaveBeenCalled();
    const none = await estimateRealEval(directEnv(e.w), cfg, CONFIG_PATH, args(e));
    expect('report' in none).toBe(false);
    const ok = await estimateRealEval(directEnv(e.w), cfg, CONFIG_PATH, args(e), sink);
    expect(ok.report).toBe('written');
    const arg = sink.commit.mock.calls[0] as unknown as [EvalPlan];
    expect(arg[0].kind).toBe('eval');
    const failing = {
      commit: () =>
        Promise.reject(new KwError('E_REAL_CORPUS_GATE', { reason: 'report_exists_mismatch' })),
    };
    await expect(
      estimateRealEval(directEnv(e.w), cfg, CONFIG_PATH, args(e), failing),
    ).rejects.toMatchObject({ code: 'E_REAL_CORPUS_GATE' });
  });
  it('闸自己也核 build 计划摘要形状(调用方绕过旗标校验时):非 64 位小写 hex -> build_plan_required,先于任何读取', async () => {
    const e = await evalWorld();
    const cfg = await e.w.loadCfg();
    for (const bad of ['', 'xyz', HEX('A'), 'a'.repeat(63)]) {
      e.w.fsLog.length = 0;
      // 先断言状态再取字段(变异后闸会走得更远并以别的错误结束,对象比对会丢 AssertionError)
      const [s] = await Promise.allSettled([
        estimateRealEval(directEnv(e.w), cfg, CONFIG_PATH, { ...args(e), buildPlanSha256: bad }),
      ]);
      expect(s.status, bad).toBe('rejected');
      const err = (s as PromiseRejectedResult).reason as {
        code?: unknown;
        detail?: { reason?: unknown };
      };
      expect(String(err.code), bad).toBe('E_REFUSED');
      expect(String(err.detail?.reason), bad).toBe('build_plan_required');
      expect(e.w.fsLog).toEqual([]);
    }
  });
  it('配置里 endpoint_env 与 key 变量同名 -> aliases_key,先于任何 env 读取', async () => {
    const e = await evalWorld();
    reconfig(e, { endpointEnv: 'KW_TEST_API_KEY' });
    const r = await e.w.run(e.argv());
    expect(r.code).toBe(2);
    expect(r.err).toContain('aliases_key');
    expect(e.w.envLog.gets).toEqual([]);
  });
});
