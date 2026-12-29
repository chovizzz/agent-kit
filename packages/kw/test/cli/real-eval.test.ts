import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import { answerQuotaCharged, createFileAnswerLedger } from '../../src/budget/answer-ledger.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { EVAL_GATES } from '../../src/cli/attempt-wire.js';
import { approveForRegisteredBuild, approveForRegisteredEval } from '../../src/cli/compose.js';
import { realEvalBudgetPortOf, realEvalPlanOf } from '../../src/cli/real-eval-budget.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { sourcesCurrencySha256 } from '../../src/realcorpus/currency-pin.js';
import type { RealCorpusPass } from '../../src/realcorpus/gate.js';
import { parseResult, parseStart } from '../../src/registry/records.js';
import { OUT } from '../corpus/env.js';
import { ENDPOINT, sha } from '../real-corpus/env.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { holds } from '../helpers/prop.js';
import {
  answerLedgerOf,
  baseWorld,
  codeOfRun,
  DATA,
  EVAL_CAP,
  FACT_LINE,
  goodAnswers,
  hostOf,
  OUT_DIR,
  PLACEHOLDER,
  REG,
  RUN,
  runEval,
  TOOL_COMMIT,
} from '../helpers/real-eval-env.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';
import type { Base, BaseOpts, Ran, RunOpts } from '../helpers/real-eval-env.js';

/**
 * KW5 C7(CONTRACT §25):`kw eval` 真装配。全部离线:录制传输、内存文件系统、合成值。
 * 生产入口不可达由 `test/gates/eval-answer-deps.test.ts` 与 `real-build-wiring.test.ts` 的 runCli 用例证明,这里直接驱动 `cmdEvalReal`。
 */
// §24 第 7 条的解除点:只在造「含 stated 的发布版」与「解除之后」的用例里放开
const wired = vi.hoisted(() => ({ open: false }));
vi.mock('../../src/source/currency-wired.js', async (orig) => {
  const actual = await orig<typeof import('../../src/source/currency-wired.js')>();
  return {
    assertCurrencyWired: (...a: Parameters<typeof actual.assertCurrencyWired>) =>
      wired.open ? undefined : actual.assertCurrencyWired(...a),
  };
});
// 被测版本的句柄:只在「句柄自报与信任锚对不上」的用例里改写,平时原样转发
const handle = vi.hoisted(() => ({ over: null as object | null }));
vi.mock('../../src/publish/reader.js', async (orig) => {
  const actual = await orig<typeof import('../../src/publish/reader.js')>();
  return {
    ...actual,
    createReleaseReader: (...a: Parameters<typeof actual.createReleaseReader>) => {
      const inner = actual.createReleaseReader(...a);
      return {
        open: async (o?: { release_id?: string }) => {
          const h = await inner.open(o);
          return handle.over === null ? h : { ...h, ...handle.over };
        },
      };
    },
  };
});
afterEach(() => {
  wired.open = false;
  handle.over = null;
});

const worlds = new Map<string, Promise<Base>>();
const world = (o: BaseOpts = {}): Promise<Base> => {
  const k = JSON.stringify(o);
  const hit = worlds.get(k) ?? baseWorld(o);
  worlds.set(k, hit);
  return hit;
};

/** 先断言文件在:没产出时是断言失败(带上本次结果),不是读文件抛错。 */
const present = (r: Ran, p: string): string => {
  expect(`${p} ${String(r.mem.exists(p))} ${r.mem.exists(p) ? '' : r.result}`).toBe(`${p} true `);
  return p;
};
const reportOf = (r: Ran, run = RUN): Record<string, unknown> =>
  JSON.parse(r.mem.readText(present(r, `${OUT_DIR}/${run}.json`))) as Record<string, unknown>;
const startOf = (r: Ran, run = RUN) =>
  parseStart(r.mem.readBytes(present(r, `${REG}/${run}/start.json`)));
const resultOf = (r: Ran, run = RUN) =>
  parseResult(r.mem.readBytes(present(r, `${REG}/${run}/result.json`)), {
    kind: 'eval',
    run_id: run,
  });

/** 一次运行对外留下的全部文字:报告与登记(原文,有哪份算哪份)、标准输出 / 错误、收尾字段、抛出的错误。 */
const tracesOf = (r: Ran, run = RUN): string =>
  [
    ...[`${OUT_DIR}/${run}.json`, `${REG}/${run}/start.json`, `${REG}/${run}/result.json`]
      .filter((p) => r.mem.exists(p))
      .map((p) => r.mem.readText(p)),
    JSON.stringify(r.emitted),
    r.out.join(''),
    r.err.join(''),
    r.thrown,
  ].join('\n');
/** 不得出现在上面任何一处的内容:语料原文、答案原值、端点、凭据值。 */
const PRIVATE = [FACT_LINE, 'shipped', 'gw.example.test', 'other.example', ENDPOINT, PLACEHOLDER];
const leaksOf = (r: Ran): string[] => PRIVATE.filter((x) => tracesOf(r).includes(x));

describe('两臂走通一次(v2 锁,真额度端口与真计划重算签出的通过物)', () => {
  it.each([
    ['chat', {}],
    ['responses(非回环端点)', { protocol: 'responses' as const }],
  ])('%s:核对 -> 登记 -> 预留 -> 请求;报告与登记一致', async (_n, o) => {
    const b = await world(o);
    const r = await runEval(b);
    expect(`${r.result}|${r.err.join('')}`).toBe('exit 0|');
    // 应答 6 题各两轮、拒答 3 与冲突 1 各一轮,两臂各跑一遍
    expect(r.bodies).toHaveLength(2 * (6 * 2 + 4));
    expect(r.log.slice(0, 4).join(' ')).toBe('register reserve request settle');
    expect(r.log.slice(-2).join(' ')).toBe('report result');
    expect(r.log.filter((e) => e === 'reserve')).toHaveLength(r.bodies.length);
    expect(r.log.filter((e) => e === 'settle')).toHaveLength(r.bodies.length);
    const rep = reportOf(r);
    const start = startOf(r);
    const result = resultOf(r);
    const snapshot = b.release_id.replace(/\.r\d+$/, '');
    expect({
      release_id: rep['release_id'],
      snapshot_id: rep['snapshot_id'],
      scoring_version: rep['scoring_version'],
      identity_source: rep['identity_source'],
      identity_proof: rep['identity_proof'],
      terminal: rep['terminal'],
    }).toEqual({
      release_id: b.release_id,
      snapshot_id: snapshot,
      scoring_version: 2,
      identity_source: 'real',
      identity_proof: 'ok',
      terminal: 'completed',
    });
    expect((rep['verdict'] as { passed: boolean }).passed).toBe(true);
    expect(start.kind).toBe('eval');
    expect(start).toMatchObject({
      model: 'm-a',
      eval_lock_sha256: b.pass.frozen?.lock_sha256,
      release_sha256: rep['release_sha256'],
      corpus_lock_sha256: b.pass.corpus.lockSha256,
      tool_commit_sha: TOOL_COMMIT,
      prompt_versions: { answer: 'kw-answer-prompt:1' },
    });
    expect({ ...start.gates }).toEqual({ ...EVAL_GATES });
    expect(result.terminal).toBe('completed');
    expect(result.outcome).toMatchObject({ passed: true, identity_proof: 'ok' });
    // 每次应答的用量是 1 + 1
    expect(result.tokens_charged).toBe(2 * r.bodies.length);
    expect(r.emitted).toHaveLength(1);
    expect(leaksOf(r)).toEqual([]);
  });

  it('原文只来自封存快照:语料根零触碰、题集四文件零触碰;应答题的两臂引用都成立', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    // 工作树一侧在过闸之后被改:不影响评测
    mem.overwrite(`${OUT}/corpus/README.md`, 'changed\n');
    // 登记之后不再读快照文件:运行期用的是登记之前核过摘要的那一份字节
    const late: string[] = [];
    const r = await runEval(b, {
      mem,
      fault: (op, p) => {
        if (p.startsWith(`${DATA}/staged/`) && mem.exists(`${REG}/${RUN}/start.json`))
          late.push(`${op} ${p}`);
        return false;
      },
    });
    expect(r.result).toBe('exit 0');
    expect(late).toEqual([]);
    const at = (p: string): string[] => [...r.touched].filter((x) => x.startsWith(p));
    expect(at(`${OUT}/corpus/`)).toEqual([]);
    expect(at('/unread')).toEqual([]);
    const snapshot = b.release_id.replace(/\.r\d+$/, '');
    expect(at(`${DATA}/staged/${snapshot}/files/repo-docs/README.md`)).toHaveLength(1);
    expect(r.bodies.some((x) => x.includes(FACT_LINE))).toBe(true);
    const rep = reportOf(r) as Record<'wiki' | 'control', { score: { cite_rate: number } }>;
    expect([rep.wiki.score.cite_rate, rep.control.score.cite_rate]).toEqual([1, 1]);
  });

  it('答题适配器实例只有 answer 授权:extract / verify / curate 一律拒;build 的实例没有 answer', async () => {
    const b = await world();
    const c = hostOf({ mem: b.s.mem.clone(), reply: () => '' });
    const made = Promise.resolve().then(() => approveForRegisteredEval(b.cfg, c.host, b.pass));
    expect(await codeOfRun(made.then(() => 0))).toBe('exit 0');
    const ev = approveForRegisteredEval(b.cfg, c.host, b.pass);
    const bu = approveForRegisteredBuild(b.cfg, c.host, b.buildPass);
    const allowed = (a: typeof ev): string =>
      (['extract', 'verify', 'curate', 'answer'] as const)
        .filter((p) => a.gate.check(a.dest, a.categories, p, c.host.clock.now()).ok)
        .join(',');
    expect(allowed(ev)).toBe('answer');
    expect(allowed(bu)).toBe('extract,verify');
    expect(
      await codeOfRun(
        Promise.resolve()
          .then(() => approveForRegisteredEval(b.cfg, c.host, b.buildPass))
          .then(() => 0),
      ),
    ).toBe('E_REAL_CORPUS_GATE:pass');
  });
});

const setSource = (c: ValidatedConfig, o: object): void =>
  void Object.assign(c.sources[0] as object, o);

/** 登记之前的每个拒绝点:[名字, 改动, 期望]。每条只动一处,其余全部合法。 */
type Refusal = [string, (b: Base) => RunOpts | Promise<RunOpts>, string];
const REFUSALS: Refusal[] = [
  ['自造的通过物', (b) => ({ pass: { ...b.pass } as RealCorpusPass }), 'E_REAL_CORPUS_GATE:pass'],
  ['build 的通过物', (b) => ({ pass: b.buildPass }), 'E_REAL_CORPUS_GATE:pass'],
  [
    '远端存放后端',
    () => ({ cfg: (c) => void Object.assign(c.storage, { backend: 'ssh' }) }),
    'E_BACKEND_UNAVAILABLE:real_corpus',
  ],
  [
    '夹具语料的配置',
    () => ({ cfg: (c) => void Object.assign(c.project, { corpus: 'fixture' }) }),
    'E_REAL_CORPUS_GATE:eval_identity',
  ],
  [
    '来源换了白名单',
    () => ({ cfg: (c) => setSource(c, { exclude: ['docs/**'] }) }),
    'E_REAL_CORPUS_GATE:eval_identity',
  ],
  [
    '额度旗标不等于确认值',
    () => ({ args: { evalMaxTokens: EVAL_CAP - 1 } }),
    'E_REAL_CORPUS_GATE:eval_identity',
  ],
  [
    '报告落在数据目录',
    () => ({ args: { out: `${DATA}/r.json` } }),
    'E_PATH_OVERLAP:eval_report_state',
  ],
  [
    '报告落在登记根',
    () => ({ args: { out: `${REG}/r.json` } }),
    'E_PATH_OVERLAP:eval_report_state',
  ],
  [
    '报告落在语料根',
    () => ({ args: { out: `${OUT}/corpus/r.json` } }),
    'E_PATH_OVERLAP:eval_report',
  ],
  [
    '报告目标已存在',
    (b) => {
      const mem = b.s.mem.clone();
      mem.writeFile(`${OUT_DIR}/${RUN}.json`, 'old');
      return { mem };
    },
    'E_REFUSED:eval_out_exists',
  ],
  [
    '没给发布版 id(不得改取当前版本)',
    () => ({ run: { release_id: undefined as unknown as string } }),
    'E_REAL_CORPUS_GATE:release',
  ],
  ['发布版 id 是空串', () => ({ run: { release_id: '' } }), 'E_REAL_CORPUS_GATE:release'],
  ['run_id 形状不合法', () => ({ run_id: '../x' }), 'E_REFUSED:eval_args_invalid'],
  [
    '发布版不存在(批准写的也是它)',
    async (b) => {
      const release_id = `${b.release_id}9`;
      return { run: { release_id }, pass: await b.passWith({}, { release_id }) };
    },
    'E_RELEASE_UNPUBLISHED:',
  ],
  [
    '封存快照被改一个字节',
    (b) => {
      const mem = b.s.mem.clone();
      const id = b.release_id.replace(/\.r\d+$/, '');
      mem.flipByte(`${DATA}/staged/${id}/files/repo-docs/README.md`);
      return { mem };
    },
    'E_SNAPSHOT_MISMATCH:',
  ],
  [
    '封存快照不在',
    (b) => {
      const mem = b.s.mem.clone();
      mem.removeTree(`${DATA}/staged/${b.release_id.replace(/\.r\d+$/, '')}`);
      return { mem };
    },
    'E_SNAPSHOT_UNSEALED:',
  ],
  [
    '验收记录的来源口径摘要不符',
    async (b) => ({ pass: await b.passWith({ sources_currency_sha256: sha('1') }) }),
    'E_REAL_CORPUS_GATE:sources_currency',
  ],
  [
    '重试次数变了(计划摘要随之变)',
    () => ({ cfg: (c) => void Object.assign(c.model.retry, { max_attempts: 3 }) }),
    'E_REAL_BUDGET_UNCONFIRMED:plan_changed',
  ],
  [
    '登记根与验收记录钉住的不同',
    async (b) => ({ pass: await b.passWith({ registry_root_sha256: sha('2') }) }),
    'E_REAL_CORPUS_GATE:registry_root',
  ],
  ['缺工具提交变量', () => ({ env: { KW_TOOL_COMMIT_SHA: undefined } }), 'E_CONFIG:bad_value'],
  [
    '账户与审批核过的不同',
    () => ({ cfg: (c) => void Object.assign(c.model, { account: 'other' }) }),
    'E_REAL_CORPUS_GATE:judge_identity',
  ],
  [
    '端点变量改投别处',
    () => ({ env: { KW_TEST_ENDPOINT: ['https:', '//other.example.invalid/v1'].join('') } }),
    'E_REAL_CORPUS_GATE:endpoint_changed',
  ],
  [
    '答题模型不是锁里的',
    () => ({ cfg: (c) => void Object.assign(c.model, { answer_model: 'm-z' }) }),
    'E_EVAL_ARMS:model',
  ],
  ['缺凭据变量', () => ({ env: { KW_TEST_API_KEY: '' } }), 'E_ADAPTER_CREDENTIAL:'],
  [
    '登记根核验不过',
    () => ({ run: { verifyRoot: () => Promise.reject(new Error('no')) } }),
    'E_REGISTRY:root',
  ],
  [
    '登记落盘失败',
    () => ({ fault: (op, p) => op === 'link' && p.endsWith('/start.json') }),
    'E_REGISTRY:start_io',
  ],
];

describe('登记之前的拒绝:零登记、零预留、零请求', () => {
  it.each(REFUSALS)('%s', async (_n, mk, want) => {
    const b = await world();
    const r = await runEval(b, await mk(b));
    expect(r.result).toBe(want);
    expect(r.log.join(' ')).toBe('');
    expect(r.thrown).not.toBe('');
    expect(leaksOf(r)).toEqual([]);
    expect(r.emitted).toEqual([]);
    expect(answerLedgerOf(r.mem, b.pass)).toBe(null);
  });

  it('通过物的真伪先于其余核对:自造的 / build 的即使旗标也不合法,仍报 pass,且没碰文件系统', async () => {
    const b = await world();
    const seen: string[] = [];
    for (const pass of [{ ...b.pass } as RealCorpusPass, b.buildPass]) {
      const r = await runEval(b, { pass, run_id: '../x' });
      seen.push(`${r.result}|${r.touched.size}`);
    }
    expect(seen).toEqual(['E_REAL_CORPUS_GATE:pass|0', 'E_REAL_CORPUS_GATE:pass|0']);
  });

  it('没给发布版 id:在打开任何发布版之前就拒,不写读取租约', async () => {
    const b = await world();
    const r = await runEval(b, { run: { release_id: undefined as unknown as string } });
    expect(`${r.result}|${r.touched.size}`).toBe('E_REAL_CORPUS_GATE:release|0');
  });

  it('判分口径 v1 的锁(闸放行)-> 装配拒', async () => {
    const r = await runEval(await world({ scoringVersion: 1 }));
    expect(`${r.result}|${r.log.join(' ')}`).toBe('E_EVAL_FREEZE:scoring_version|');
  });

  it('发布版由内容不同的语料构建 -> snapshot_mismatch', async () => {
    const other = await world({ tag: ' 乙' });
    const b = await world();
    // 甲的发布版与存放目录,配乙的通过物与配置;乙的批准写的就是甲的发布版,拦下它的只能是快照核对
    const pass = await other.passWith(
      {},
      { release_id: b.release_id, release_sha256: b.release_sha256 },
    );
    const r = await runEval({ ...b, cfg: other.cfg, pass });
    expect(`${r.result}|${r.log.join(' ')}`).toBe('E_REAL_CORPUS_GATE:snapshot_mismatch|');
  });

  it('句柄缺信任锚 / 缺快照 id / id 对不上 -> release', async () => {
    const b = await world();
    const seen: string[] = [];
    for (const over of [
      { anchor: undefined },
      { snapshot_id: undefined },
      { snapshot_id: 'g00000009-00000000' },
      { release_id: 'g00000009-00000000.r001' },
    ]) {
      handle.over = over;
      const r = await runEval(b);
      seen.push(`${r.result}|${r.log.join(' ')}`);
    }
    expect(seen).toEqual(Array.from({ length: 4 }, () => 'E_REAL_CORPUS_GATE:release|'));
  });

  it('答题账本里已有别的调用身份 -> ident_mismatch,不登记', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    await seedLedger(mem, b, 10);
    const r = await runEval(b, { mem });
    expect(`${r.result}|${r.log.join(' ')}`).toBe('E_LEDGER_CONFLICT:ident_mismatch|');
  });

  it('含 stated 的发布版:未接线 -> not_wired;接线后验收记录缺键 -> sources_currency,带对的键 -> 通过', async () => {
    const stated = sourcesCurrencySha256([
      { id: 'repo-docs', format: 'markdown', currency: 'stated' },
    ]);
    wired.open = true;
    const b = await world({ currency: 'stated', acceptance: { sources_currency_sha256: stated } });
    const noKey = await b.passWith({});
    const seen: string[] = [];
    for (const [open, pass] of [
      [false, b.pass],
      [true, noKey],
      [true, b.pass],
    ] as const) {
      wired.open = open;
      const r = await runEval(b, { pass });
      seen.push(`${r.result}|${r.log[0] ?? ''}`);
    }
    expect(seen).toEqual([
      'E_CONFIG:not_wired|',
      'E_REAL_CORPUS_GATE:sources_currency|',
      'exit 0|register',
    ]);
  });

  it('属性:上面任意几处改动叠加,请求、预留、登记次数恒为 0', async () => {
    const b = await world();
    // 通过物只能整份替换,叠加时只取一份;其余按字段合并
    await holds(
      fc.asyncProperty(fc.subarray(REFUSALS, { minLength: 1, maxLength: 4 }), async (picked) => {
        const parts: RunOpts[] = [];
        // 逐个取:换验收记录的改动要重写受控文件再过闸,不能并行
        for (const [, mk] of picked) parts.push(await mk(b));
        const cfgs = parts.flatMap((p) => (p.cfg === undefined ? [] : [p.cfg]));
        const merged: RunOpts = {
          ...Object.assign({}, ...parts),
          args: Object.assign({}, ...parts.map((p) => p.args)) as object,
          env: Object.assign({}, ...parts.map((p) => p.env)) as object,
          cfg: (c) => cfgs.forEach((f) => f(c)),
        };
        const r = await runEval(b, merged);
        expect(r.result.startsWith('E_')).toBe(true);
        expect(`${r.bodies.length}|${r.log.join(' ')}`).toBe('0|');
      }),
      { numRuns: 30 },
    );
  });
});

/** 在该额度身份的答题账本里放一笔未结算预留(别的 run;调用身份缺省也是别的,`same` = 与本次评测相同)。 */
async function seedLedger(mem: MemFs, b: Base, tokens: number, same = false): Promise<void> {
  const dir = `${DATA}/eval/answer-ledger`;
  mem.mkdirp(dir, 0o700);
  const { host } = hostOf({ mem, reply: () => '' });
  const clock = host.clock;
  const lock = {
    host: 'h',
    pid: 1,
    isPidAlive: () => false,
    sleep: () => Promise.resolve(),
    newNonce: () => 'seed',
  };
  const gate = createAnswerGate({
    main: createMemoryLedger(clock),
    answer: createFileAnswerLedger({
      fs: mem,
      clock,
      dir,
      quotaId: b.pass.budget.quota_id,
      lock,
      checkLeaf: () => Promise.resolve(),
    }),
    clock,
    budget: { ...b.cfg.model.budget, call_max_tokens: tokens, daily_max_tokens: tokens },
    evalMaxTokens: tokens,
    ident: {
      adapter: 'gateway',
      model: same ? 'm-a' : 'm-other',
      wire_version: same ? b.pass.judge.wire_version : 'w',
      endpoint_origin_sha256: same ? b.pass.judge.endpoint_origin_sha256 : sha('3'),
    },
    timeoutMs: 1000,
  });
  const got = await gate.reserve({
    run_id: 'run-seed',
    arm: 'wiki',
    call_id: 'c',
    attempt: 1,
    input_upper: tokens - 1,
    output_cap: 1,
  });
  expect(got.kind).toBe('reserved');
}

describe('eval 额度端口(真闸里跑;已计额取答题账本)', () => {
  const approve = async (prep: (mem: MemFs, b: Base) => void | Promise<void>): Promise<string> => {
    const b = await world();
    const mem = b.s.mem.clone();
    await prep(mem, b);
    const { host } = hostOf({ mem, reply: () => '' });
    return codeOfRun(
      b.s
        .run('eval', {
          evalBudgetTokens: EVAL_CAP,
          budget: realEvalBudgetPortOf(host, b.cfg),
          planOf: realEvalPlanOf({ fs: mem, clock: host.clock }),
        })
        .then(() => 0),
    );
  };
  const dir = `${DATA}/eval/answer-ledger`;
  const unreadable = 'E_REAL_BUDGET_UNCONFIRMED:ledger_unreadable';
  it.each<[string, (mem: MemFs, b: Base) => void | Promise<void>, string]>([
    ['目录还不存在 = 已计 0', () => undefined, 'exit 0'],
    ['小额已计', (m, b) => seedLedger(m, b, 10), 'exit 0'],
    [
      '额度被未结算预留占满',
      (m, b) => seedLedger(m, b, EVAL_CAP),
      'E_REAL_BUDGET_UNCONFIRMED:quota_exhausted',
    ],
    [
      '目录是符号链接',
      (m) => {
        m.mkdirp(`${DATA}/eval`, 0o700);
        m.mkdirp(`${DATA}/eval/elsewhere`, 0o700);
        m.symlink(`${DATA}/eval/elsewhere`, dir);
      },
      unreadable,
    ],
    [
      '目录位置上是常规文件',
      (m) => {
        m.mkdirp(`${DATA}/eval`, 0o700);
        m.writeFile(dir, 'x', 0o600);
      },
      unreadable,
    ],
    ['祖先是常规文件', (m) => m.writeFile(`${DATA}/eval`, 'x'), unreadable],
    [
      '目录里有不认识的文件',
      (m) => {
        m.mkdirp(dir, 0o700);
        m.writeFile(`${dir}/notes.txt`, 'x');
      },
      unreadable,
    ],
  ])('%s', async (_n, prep, want) => {
    expect(await approve(prep)).toBe(want);
  });
});

describe('额度账本', () => {
  it('同一额度三次 attempt:已计额累加、同一被测版本;旧 run_id 换登记根也拒', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    const shas = new Set<unknown>();
    let sum = 0;
    for (const run_id of ['run-k1', 'run-k2', 'run-k3']) {
      const r = await runEval(b, { mem, run_id });
      expect(r.result).toBe('exit 0');
      sum += resultOf(r, run_id).tokens_charged;
      shas.add((startOf(r, run_id) as { release_sha256?: string }).release_sha256);
      const st = answerLedgerOf(mem, b.pass);
      expect(st === null ? null : answerQuotaCharged(st)).toBe(sum);
    }
    expect(shas.size).toBe(1);
    const same = await runEval(b, { mem, run_id: 'run-k1', args: { out: `${OUT_DIR}/x.json` } });
    mem.mkdirp('/reg2', 0o700);
    const moved = await runEval(b, {
      mem,
      run_id: 'run-k1',
      registry_root: '/reg2',
      args: { out: `${OUT_DIR}/y.json` },
    });
    for (const r of [same, moved])
      expect(`${r.result}|${r.log.join(' ')}`).toBe('E_REGISTRY:run_id_reused|');
  });

  it('认领先落盘再登记:认领目录与它的父目录都在写 start 之前同步过', async () => {
    const b = await world();
    const ops: string[] = [];
    const r = await runEval(b, {
      fault: (op, p) => {
        ops.push(`${op} ${p}`);
        return false;
      },
    });
    expect(r.result).toBe('exit 0');
    const claim = ops.findIndex((x) => x.startsWith(`mkdir ${DATA}/eval/answer-runs/`));
    const start = ops.findIndex((x) => x.startsWith('link ') && x.endsWith('/start.json'));
    expect(claim).toBeGreaterThan(-1);
    const synced = ops.slice(claim, start).filter((x) => x.startsWith(`fsyncDir ${DATA}/eval`));
    expect(synced).toEqual([`fsyncDir ${DATA}/eval/answer-runs`, `fsyncDir ${DATA}/eval`]);
  });

  it('认领记录丢了、又换了登记根:答题账本里有这个 run_id 就仍拒,零登记、零请求', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    expect((await runEval(b, { mem, run_id: 'run-k1' })).result).toBe('exit 0');
    mem.removeTree(`${DATA}/eval/answer-runs`);
    mem.mkdirp('/reg2', 0o700);
    const r = await runEval(b, {
      mem,
      run_id: 'run-k1',
      registry_root: '/reg2',
      args: { out: `${OUT_DIR}/x.json` },
    });
    expect(`${r.result}|${r.log.join(' ')}`).toBe('E_REGISTRY:run_id_reused|');
  });

  it('属性:任一次请求时进程消失,重跑不重复扣:遗留的一笔按预留全额恰计一次', async () => {
    const b = await world();
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: 31 }), async (at) => {
        const mem = b.s.mem.clone();
        const died = await runEval(b, {
          mem,
          run_id: 'run-c1',
          onPost: (c, n) => {
            if (n === at) c.dead.on = true;
          },
        });
        expect(died.bodies).toHaveLength(at + 1);
        expect(mem.exists(`${REG}/run-c1/result.json`)).toBe(false);
        const left = answerLedgerOf(mem, b.pass);
        const open = [...(left?.res.values() ?? [])].filter((x) => x.settle === undefined);
        expect(open).toHaveLength(1);
        const before = left === null ? -1 : answerQuotaCharged(left);
        expect(before).toBe(2 * at + (open[0]?.reserve.tokens ?? -1));
        const again = await runEval(b, { mem, run_id: 'run-c1' });
        expect(`${again.result}|${again.log.join(' ')}`).toBe('E_REGISTRY:run_id_reused|');
        const next = await runEval(b, { mem, run_id: 'run-c2' });
        expect(next.result).toBe('exit 0');
        const after = answerLedgerOf(mem, b.pass);
        expect(after === null ? -1 : answerQuotaCharged(after)).toBe(
          before + resultOf(next, 'run-c2').tokens_charged,
        );
      }),
      { numRuns: 8 },
    );
  });

  it('上限按额度身份累计:别的 run 已占到只剩 1,本 run 零请求、budget_exhausted、不通过', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    await seedLedger(mem, b, EVAL_CAP - 1, true);
    const r = await runEval(b, {
      mem,
      // 日额度放到最大:拒绝只能来自额度身份的累计上限
      cfg: (c) => void Object.assign(c.model.budget, { daily_max_tokens: Number.MAX_SAFE_INTEGER }),
    });
    expect(`${r.result}|${r.log.join(' ')}`).toBe('exit 5|register report result');
    const ledger = mem.readText(`${DATA}/eval/answer-ledger/${b.pass.budget.quota_id}.jsonl`);
    expect([...new Set(ledger.match(/"layer":"[a-z]+"/g) ?? [])]).toEqual(['"layer":"run"']);
    expect(resultOf(r)).toMatchObject({
      terminal: 'budget_exhausted',
      outcome: { passed: false },
    });
  });

  it('同一 run_id 两次调用交错(换登记根、第一次尚未登记):后到的零登记、零请求,先到的不受影响', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    mem.mkdirp('/reg2', 0o700);
    let inner: Ran | undefined;
    const early: boolean[] = [];
    const outer = await runEval(b, {
      mem,
      run: {
        // 登记根核验发生在登记落盘之前:账本里还没有任何预留,账本核对拦不住,只有原子认领拦得住
        verifyRoot: async () => {
          // 前提先钉住:此刻确实既没登记也没预留,否则拦下后到者的可能是别的检查
          early.push(
            answerLedgerOf(mem, b.pass) === null && !mem.exists(`${REG}/${RUN}/start.json`),
          );
          inner ??= await runEval(b, {
            mem,
            registry_root: '/reg2',
            args: { out: `${OUT_DIR}/inner.json` },
          });
        },
      },
    });
    expect(early[0]).toBe(true);
    expect(`${String(inner?.result)}|${String(inner?.log.join(' '))}`).toBe(
      'E_REGISTRY:run_id_reused|',
    );
    expect(outer.result).toBe('exit 0');
    const st = answerLedgerOf(mem, b.pass);
    expect(st === null ? null : answerQuotaCharged(st)).toBe(2 * outer.bodies.length);
  });

  it('当日额度不够:零请求,终态 budget_exhausted、不通过,报告照写', async () => {
    const b = await world();
    const r = await runEval(b, {
      cfg: (c) => void Object.assign(c.model.budget, { daily_max_tokens: 1 }),
    });
    expect(`${r.result}|${r.bodies.length}|${r.log.join(' ')}`).toBe(
      'exit 5|0|register report result',
    );
    expect(resultOf(r)).toMatchObject({
      terminal: 'budget_exhausted',
      tokens_charged: 0,
      outcome: { passed: false, identity_proof: 'absent' },
    });
    expect((reportOf(r)['verdict'] as { passed: boolean }).passed).toBe(false);
  });
});

describe('登记之后的结局', () => {
  it('中途收到中止信号:当前这笔之后不再发送,终态 aborted', async () => {
    const b = await world();
    const ac = new AbortController();
    const r = await runEval(b, {
      run: { signal: ac.signal },
      onPost: (_c, n) => {
        if (n === 2) ac.abort();
      },
    });
    expect(`${r.result}|${r.bodies.length}|${resultOf(r).terminal}`).toBe('exit 5|3|aborted');
    expect(leaksOf(r)).toEqual([]);
  });
  it('等待预留期间收到中止信号:已预留的这一笔不发送、照样结算,终态 aborted', async () => {
    const b = await world();
    const mem = b.s.mem.clone();
    const ac = new AbortController();
    const r = await runEval(b, {
      mem,
      run: { signal: ac.signal },
      // 登记之后第一次碰答题账本 = 第一笔预留取锁,此时登记守卫已经放行
      fault: (_op, p) => {
        if (p.includes('/answer-ledger/') && mem.exists(`${REG}/${RUN}/start.json`)) ac.abort();
        return false;
      },
    });
    expect(`${r.result}|${r.log.join(' ')}|${resultOf(r).terminal}`).toBe(
      'exit 5|register reserve settle report result|aborted',
    );
    expect(leaksOf(r)).toEqual([]);
  });
  it('报告开始提交之后才收到中止信号:报告、登记、退出码仍是同一结论', async () => {
    const b = await world();
    const ac = new AbortController();
    const r = await runEval(b, {
      run: { signal: ac.signal },
      fault: (op, p) => {
        if (op === 'link' && p.startsWith(OUT_DIR)) ac.abort();
        return false;
      },
    });
    expect(ac.signal.aborted).toBe(true);
    expect(`${r.result}|${resultOf(r).terminal}|${String(reportOf(r)['terminal'])}`).toBe(
      'exit 0|completed|completed',
    );
  });
  it('答错:评测完成但不通过,报告与登记一致', async () => {
    const b = await world();
    const good = goodAnswers(b.factId);
    const r = await runEval(b, {
      reply: (q, n) => good(q, n).replaceAll('"value":"shipped"', '"value":"blocked"'),
    });
    expect(`${r.result}|${resultOf(r).terminal}`).toBe('exit 5|completed');
    expect(resultOf(r).outcome).toMatchObject({
      passed: false,
      thresholds_passed: { wrong_current: false, sample_complete: true },
    });
    expect((reportOf(r)['verdict'] as { passed: boolean }).passed).toBe(false);
  });
  it('模型回出的内容命中出站扫描:下一轮不发送、按题计错,命中内容不进任何请求', async () => {
    const b = await world();
    const bad = syntheticAwsKey();
    const good = goodAnswers(b.factId);
    const r = await runEval(b, {
      reply: (q, n) =>
        q.system.includes('source files') && q.user.includes('合成应答 0')
          ? JSON.stringify({ action: 'tool', tool: 'grep', args: { pattern: bad } })
          : good(q, n),
    });
    expect(r.bodies.filter((x) => x.includes(bad))).toEqual([]);
    expect(reportOf(r)['model_failures']).toEqual([
      { arm: 'control', id: 'a0', why: 'denied:outbound_scan' },
    ]);
    const { control } = reportOf(r) as {
      control: { results: Array<{ id: string; failure: string | null }> };
    };
    expect(control.results.filter((x) => x.failure !== null).map((x) => x.id)).toEqual(['a0']);
    expect(leaksOf(r)).toEqual([]);
    expect(tracesOf(r).includes(bad)).toBe(false);
    expect(resultOf(r).terminal).toBe('completed');
  });
  it('余额不足(402):之后不再发任何请求,终态 failed,报告写明原因', async () => {
    const b = await world();
    const full = await runEval(b);
    const r = await runEval(b, { statusOf: (n) => (n === 0 ? 402 : 200) });
    expect(full.bodies.length).toBeGreaterThan(2);
    expect(r.bodies).toHaveLength(1);
    expect(r.log.filter((x) => x === 'reserve')).toHaveLength(1);
    expect(`${r.result}|${resultOf(r).terminal}|${String(reportOf(r)['terminal'])}`).toBe(
      'exit 5|failed|failed',
    );
    expect(resultOf(r).outcome).toMatchObject({ passed: false });
    const whys = (reportOf(r)['model_failures'] as Array<{ why: string }>).map((f) => f.why);
    expect(whys[0]).toBe('protocol_error:http_402');
    expect(new Set(whys.slice(1))).toEqual(new Set(['denied:attempt']));
    expect(leaksOf(r)).toEqual([]);
  });
  it('余额不足落在最后一笔请求:没有后续可拦,终态仍是 failed、不通过', async () => {
    const b = await world();
    const last = (await runEval(b)).bodies.length - 1;
    const r = await runEval(b, { statusOf: (n) => (n === last ? 402 : 200) });
    expect(r.bodies).toHaveLength(last + 1);
    expect(`${r.result}|${resultOf(r).terminal}|${String(reportOf(r)['terminal'])}`).toBe(
      'exit 5|failed|failed',
    );
    expect(resultOf(r).outcome).toMatchObject({ passed: false });
  });
  it('报告提交失败:终态 failed、不通过,用量照实登记', async () => {
    const b = await world();
    const r = await runEval(b, { fault: (op, p) => op === 'link' && p.startsWith(OUT_DIR) });
    expect(r.result).toBe('other:io');
    expect(leaksOf(r)).toEqual([]);
    expect(resultOf(r)).toMatchObject({
      terminal: 'failed',
      tokens_charged: 2 * r.bodies.length,
      outcome: { passed: false },
    });
  });
});
