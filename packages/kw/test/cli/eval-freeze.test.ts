import { afterEach, describe, expect, it, vi } from 'vitest';
import { scoringVersionOf } from '../../src/eval/freeze.js';
import type { FreezeLockV2 } from '../../src/eval/freeze.js';
import { sha256Hex } from '../../src/util/hash.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';
import {
  A_CANARY,
  ANSWER_MODEL,
  DIGEST,
  estimated,
  FROZEN,
  freezeWorld,
  IN,
  LOCK,
  Q_CANARY,
  questionsOf,
  specOf,
} from '../helpers/freeze-world.js';
import type { FreezeWorld, Q } from '../helpers/freeze-world.js';
import {
  BODY_CANARY,
  CONFIG_PATH,
  CTL,
  DATA_DIR,
  isWriteOp,
  STORE_DIR,
} from '../helpers/real-estimate-env.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';

/**
 * KW5 C8(CONTRACT §26 第 2 条):`kw eval-freeze`。全部离线:内存文件系统、合成语料与题集、真 YAML 走真实 `readConfig`。
 */
afterEach(() => vi.restoreAllMocks());

type Ran = Awaited<ReturnType<FreezeWorld['freeze']>>;
const codeOf = (r: Ran): string => /^error: (\S+)/.exec(r.err)?.[1] ?? 'NONE';
const detailOf = (r: Ran): Record<string, unknown> =>
  JSON.parse(/^error: \S+ (.*)$/m.exec(r.err)?.[1] ?? '{}') as Record<string, unknown>;
/** 拒绝:错误码 + 原因;没有标准输出、没有任何写类文件系统操作、没有网络与工厂、只读过语料锁那一个变量。 */
const tell = (f: FreezeWorld, r: Ran): string =>
  [
    codeOf(r),
    String(detailOf(r)['reason'] ?? ''),
    r.out,
    f.w.fsLog.filter(isWriteOp).length,
    f.w.factories.length + f.w.fetchCalls(),
    f.w.envLog.violations.length,
  ].join('|');
const refused = (code: string, reason: string): string => `${code}|${reason}||0|0|0`;
const leaks = (r: Ran): string[] =>
  [Q_CANARY, A_CANARY, BODY_CANARY, IN, FROZEN, 'Key0', 'KeyC'].filter((x) =>
    `${r.out}${r.err}`.includes(x),
  );
const lockOf = (f: FreezeWorld): FreezeLockV2 => JSON.parse(f.w.mem.readText(LOCK)) as FreezeLockV2;

describe('产出', () => {
  it('锁是口径 2 版、绑定语料锁与题集字节;输出只有摘要与计数;输入一字未动;估算入口接受这份锁', async () => {
    const f = await freezeWorld();
    const before = ['questions.json', 'spec.json', 'control-script.json'].map((n) =>
      f.w.mem.readText(`${IN}/${n}`),
    );
    const r = await f.freeze();
    expect(`${r.code}|${r.err}`).toBe('0|');
    const lock = lockOf(f);
    expect(scoringVersionOf(lock.scoring_sha256)).toBe(2);
    expect(lock).toMatchObject({
      kw_eval_lock: 2,
      provenance: 'owner_confirmed_real',
      corpus_lock_sha256: f.w.s.lockSha,
      questions_sha256: sha256Hex(f.w.mem.readBytes(`${IN}/questions.json`)),
      kinds: { answer: 6, refuse: 3, conflict: 1 },
    });
    const sha = sha256Hex(f.w.mem.readBytes(LOCK));
    expect(f.w.mem.readText(DIGEST)).toBe(`${sha}  EVAL.lock.json\n`);
    expect(f.w.fields()).toEqual({
      frozen: true,
      eval_lock_sha256: sha,
      questions_sha256: lock.questions_sha256,
      corpus_lock_sha256: f.w.s.lockSha,
      control_script_sha256: sha256Hex(f.w.mem.readBytes(`${IN}/control-script.json`)),
      scoring_version: 2,
      provenance: 'owner_confirmed_real',
      sample_size: 10,
      kinds: { answer: 6, refuse: 3, conflict: 1 },
      thresholds: specOf()['thresholds'],
      answer_model: ANSWER_MODEL,
    });
    expect(leaks(r)).toEqual([]);
    expect(f.w.mem.list(FROZEN).sort()).toEqual(['EVAL.lock.json', 'EVAL.lock.sha256']);
    expect(f.w.mem.modeOf(LOCK) & 0o777).toBe(0o600);
    expect(
      ['questions.json', 'spec.json', 'control-script.json'].map((n) =>
        f.w.mem.readText(`${IN}/${n}`),
      ),
    ).toEqual(before);
    expect(f.w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(f.w.envLog.violations).toEqual([]);
  });

  it('冻出来的锁直接能过 eval 估算', async () => {
    const f = await freezeWorld();
    const plans = await estimated(f);
    expect(plans.eval).toMatch(/^[0-9a-f]{64}$/);
  });

  it('草稿来源可冻(供演练),但估算入口仍拒', async () => {
    const f = await freezeWorld();
    f.put({ spec: specOf({ provenance: 'draft' }) });
    expect((await f.freeze()).code).toBe(0);
    expect(lockOf(f).provenance).toBe('draft');
    const g = await freezeWorld();
    g.put({ spec: specOf({ provenance: 'draft' }) });
    // `estimated` 依次跑冻结、构建估算、评测估算:停在最后一步
    await expect(estimated(g)).rejects.toThrow(/^eval: .*questions_unconfirmed/);
  });
});

describe('判分口径只有 2 版', () => {
  it.each([
    ['1 版', specOf({ scoring_version: 1 })],
    ['3 版', specOf({ scoring_version: 3 })],
    ['字符串', specOf({ scoring_version: '2' })],
    ['没写', Object.fromEntries(Object.entries(specOf()).filter(([k]) => k !== 'scoring_version'))],
  ])('%s -> scoring_version,零写入', async (_n, spec) => {
    const f = await freezeWorld();
    f.put({ spec });
    expect(tell(f, await f.freeze())).toBe(refused('E_EVAL_FREEZE', 'scoring_version'));
  });
});

describe('冻结说明的形状', () => {
  const t = specOf()['thresholds'] as Record<string, unknown>;
  const arms = specOf()['arms'] as Record<string, unknown>;
  it.each([
    ['多一个键', specOf({ extra: 1 }), 'spec_shape'],
    ['说明版本不对', specOf({ kw_eval_freeze_spec: 2 }), 'spec_shape'],
    ['来源取值不对', specOf({ provenance: 'other' }), 'provenance'],
    ['门槛不是对象', specOf({ thresholds: [] }), 'spec_shape'],
    ['门槛缺键', specOf({ thresholds: { wrong_current_max: 0 } }), 'threshold_invalid'],
    [
      '应拒答却答的门槛不为 0',
      specOf({ thresholds: { ...t, should_refuse_answered_max: 1 } }),
      'threshold_invalid',
    ],
    ['真题集门槛未定', specOf({ thresholds: { ...t, answer_rate_min: null } }), 'threshold_unset'],
    ['两臂缺预算', specOf({ arms: { model_id: ANSWER_MODEL } }), 'keys:arms'],
    ['两臂没有模型名', specOf({ arms: { budget: arms['budget'] } }), 'spec_shape'],
    ['冲突属性不是对象', specOf({ conflict_attributes: ['x'] }), 'spec_shape'],
  ])('%s -> 拒,零写入', async (_n, spec, reason) => {
    const f = await freezeWorld();
    f.put({ spec });
    expect(tell(f, await f.freeze())).toBe(refused('E_EVAL_FREEZE', reason));
  });
  it('说明里的模型名与配置的答题模型不同 -> E_EVAL_ARMS', async () => {
    const f = await freezeWorld();
    f.put({ spec: specOf({ arms: { ...arms, model_id: 'm-other' } }) });
    expect(tell(f, await f.freeze())).toBe(refused('E_EVAL_ARMS', 'model'));
  });
});

/** 换掉某一题的 `expect`(其余不动)。 */
const withExpect = (id: string, expect_: Q['expect']): Q[] =>
  questionsOf().map((q) => (q.id === id ? { ...q, expect: expect_ } : q));

describe('题集键必须落在仓外配置的属性枚举内:缺什么就说缺什么,不带题目与答案', () => {
  it('配置里没有冲突题要的属性 -> attribute_missing,点名路径与属性', async () => {
    const f = await freezeWorld({ attributes: 'owner' });
    const r = await f.freeze();
    expect(tell(f, r)).toBe(refused('E_EVAL_FREEZE', 'attribute_missing'));
    expect(detailOf(r)).toEqual({
      reason: 'attribute_missing',
      question: 10,
      path: 'project.entity_types.repo.attributes',
      missing: 'marker',
    });
    expect(leaks(r)).toEqual([]);
  });
  it('应答题的属性 / 实体类型没登记、键形状不对', async () => {
    const seen: string[] = [];
    for (const fact_key of [
      'repo/Key0/nope',
      'other/Key0/owner',
      'constructor/Key0/owner',
      'repo/ Key0/owner',
    ]) {
      const f = await freezeWorld();
      f.put({ questions: withExpect('a0', { kind: 'answer', fact_key, value: 'v' }) });
      const r = await f.freeze();
      seen.push(`${tell(f, r)}|${String(detailOf(r)['missing'] ?? '')}`);
      expect(leaks(r)).toEqual([]);
    }
    expect(seen).toEqual([
      `${refused('E_EVAL_FREEZE', 'attribute_missing')}|nope`,
      `${refused('E_EVAL_FREEZE', 'entity_type_missing')}|other`,
      `${refused('E_EVAL_FREEZE', 'entity_type_missing')}|constructor`,
      `${refused('E_EVAL_FREEZE', 'entity_key')}|`,
    ]);
  });
  it('属性名不是枚举名形状(可能是正文)-> 不回显', async () => {
    const f = await freezeWorld();
    const odd = `Odd ${A_CANARY}`;
    f.put({
      questions: withExpect('a0', { kind: 'answer', fact_key: `repo/k/${odd}`, value: 'v' }),
    });
    const r = await f.freeze();
    expect(detailOf(r)['missing']).toBe('<bad_name>');
    expect(leaks(r)).toEqual([]);
  });
  it('冲突题没有事实键:说明里也没给属性 -> conflict_attribute_undeclared;给了且已登记 -> 通过', async () => {
    const questions = withExpect('c0', { kind: 'conflict' });
    const f = await freezeWorld();
    f.put({ questions });
    const r = await f.freeze();
    expect(tell(f, r)).toBe(refused('E_EVAL_FREEZE', 'conflict_attribute_undeclared'));
    expect(detailOf(r)['question']).toBe(10);
    f.put({ questions, spec: specOf({ conflict_attributes: { c0: 'repo/marker' } }) });
    expect((await f.freeze()).code).toBe(0);
  });
  it('说明里的冲突属性:没登记 / 形状不对 / 与事实键不一致 / 指到不存在或非冲突的题', async () => {
    const bare = withExpect('c0', { kind: 'conflict' });
    const cases: Array<[Q[], Record<string, string>, string]> = [
      [bare, { c0: 'repo/nope' }, 'attribute_missing'],
      [bare, { c0: 'repo' }, 'conflict_attribute_shape'],
      [questionsOf(), { c0: 'repo/owner' }, 'conflict_attribute_mismatch'],
      [questionsOf(), { zz: 'repo/marker' }, 'conflict_attribute_unknown_question'],
      [questionsOf(), { a0: 'repo/owner' }, 'conflict_attribute_unknown_question'],
    ];
    const seen: string[] = [];
    for (const [questions, conflict_attributes] of cases) {
      const f = await freezeWorld();
      f.put({ questions, spec: specOf({ conflict_attributes }) });
      seen.push(tell(f, await f.freeze()));
    }
    expect(seen).toEqual(cases.map(([, , reason]) => refused('E_EVAL_FREEZE', reason)));
  });
});

describe('题集内容', () => {
  it('题目文本命中扫描规则 -> E_REAL_CORPUS_SCAN_HIT,命中内容不回显,零写入', async () => {
    const hit = syntheticAwsKey();
    const f = await freezeWorld();
    f.put({
      questions: questionsOf().map((q) => (q.id === 'r0' ? { ...q, question: `问 ${hit}` } : q)),
    });
    const r = await f.freeze();
    expect(codeOf(r)).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(`${r.out}${r.err}`.includes(hit)).toBe(false);
    // 标签由序号生成(输出的是它的摘要),不由题 id 生成
    const n = questionsOf().findIndex((q) => q.id === 'r0');
    expect(r.err).toContain(sha256Hex(`questions[${n}]`).slice(0, 16));
    expect(f.w.fsLog.filter(isWriteOp)).toEqual([]);
  });
  it('样本不足 -> kind_empty / sample_floor', async () => {
    const seen: string[] = [];
    for (const drop of ['c0', 'a0']) {
      const f = await freezeWorld();
      f.put({ questions: questionsOf().filter((q) => q.id !== drop) });
      seen.push(tell(f, await f.freeze()));
    }
    expect(seen).toEqual([
      refused('E_EVAL_FREEZE', 'kind_empty'),
      refused('E_EVAL_FREEZE', 'sample_floor'),
    ]);
  });
});

describe('已有锁不覆盖;落盘分两步', () => {
  it('锁已存在(哪怕同样的输入)-> lock_exists,原文件逐字节不变', async () => {
    const f = await freezeWorld();
    expect((await f.freeze()).code).toBe(0);
    const was = [f.w.mem.readText(LOCK), f.w.mem.readText(DIGEST)];
    f.w.fsLog.length = 0;
    expect(tell(f, await f.freeze())).toBe(refused('E_EVAL_FREEZE', 'lock_exists'));
    expect([f.w.mem.readText(LOCK), f.w.mem.readText(DIGEST)]).toEqual(was);
  });
  it('核对之后、落盘之前冒出来的锁也不被覆盖', async () => {
    const f = await freezeWorld();
    const inner = f.w.mem.link.bind(f.w.mem);
    vi.spyOn(f.w.mem, 'link').mockImplementation(async (from, to) => {
      if (to === LOCK && !f.w.mem.exists(LOCK)) f.w.mem.writeFile(LOCK, 'theirs', 0o600);
      return inner(from, to);
    });
    const r = await f.freeze();
    expect(`${codeOf(r)}|${String(detailOf(r)['reason'])}|${r.out}`).toBe(
      'E_EVAL_FREEZE|lock_exists|',
    );
    expect(f.w.mem.readText(LOCK)).toBe('theirs');
  });
  it('停在摘要与锁之间:没有锁 = 没冻成;同样的输入重跑可续,换了输入则拒', async () => {
    const f = await freezeWorld();
    const inner = f.w.mem.link.bind(f.w.mem);
    const spy = vi.spyOn(f.w.mem, 'link').mockImplementation(async (from, to) => {
      if (to === LOCK) throw new Error('io');
      return inner(from, to);
    });
    expect((await f.freeze()).code).not.toBe(0);
    expect([f.w.mem.exists(DIGEST), f.w.mem.exists(LOCK)]).toEqual([true, false]);
    spy.mockRestore();
    f.put({ script: '{"script":[1]}' });
    const other = await f.freeze();
    expect(`${codeOf(other)}|${String(detailOf(other)['reason'])}`).toBe(
      'E_EVAL_FREEZE|lock_digest_exists',
    );
    expect(f.w.mem.exists(LOCK)).toBe(false);
    f.put({});
    expect((await f.freeze()).code).toBe(0);
    expect(f.w.mem.exists(LOCK)).toBe(true);
  });
});

describe('位置与旗标', () => {
  it.each([
    ['语料导出目录', `${OUT}/x`, 'E_PATH_OVERLAP'],
    ['数据目录', `${DATA_DIR}/frozen`, 'E_PATH_OVERLAP'],
    ['存储根', `${STORE_DIR}/x`, 'E_PATH_OVERLAP'],
    ['工具仓库', `${TOOL_REPO}/x`, 'E_PATH_IN_TOOL_REPO'],
  ])('输出落在%s -> 拒,零写入', async (_n, outDir, code) => {
    const f = await freezeWorld();
    const r = await f.freeze({ '--out-dir': outDir });
    expect(tell(f, r)).toBe(refused(code, ''));
  });
  it('输入在工具仓库内 / git 工作树内 / 语料根内 / 不存在 -> 拒', async () => {
    const seen: string[] = [];
    const f = await freezeWorld();
    f.w.mem.mkdirp('/wt/.git');
    for (const p of [
      `${TOOL_REPO}/q.json`,
      '/wt/q.json',
      `${OUT}/corpus/README.md`,
      `${IN}/absent.json`,
    ]) {
      f.w.fsLog.length = 0;
      seen.push(tell(f, await f.freeze({ '--questions': p })));
    }
    expect(seen).toEqual([
      refused('E_PATH_IN_TOOL_REPO', ''),
      refused('E_PATH_IN_GIT_TREE', ''),
      refused('E_REAL_CORPUS_GATE', 'control_in_root'),
      refused('E_REFUSED', 'eval_input_unreadable'),
    ]);
  });
  it('缺任一旗标 -> eval_args_missing;非规范路径 -> path_not_canonical;都在读配置之前', async () => {
    const f = await freezeWorld();
    const flags = ['--config', '--questions', '--control-script', '--spec', '--out-dir'];
    const seen: string[] = [];
    for (const k of flags) {
      f.w.fsLog.length = 0;
      seen.push(`${tell(f, await f.freeze({ [k]: undefined }))}|${f.w.fsLog.length}`);
      seen.push(`${tell(f, await f.freeze({ [k]: 'rel/x' }))}|${f.w.fsLog.length}`);
    }
    expect(seen).toEqual(
      flags.flatMap(() => [
        `${refused('E_REFUSED', 'eval_args_missing')}|0`,
        `${refused('E_CONFIG', 'path_not_canonical')}|0`,
      ]),
    );
    expect(f.w.envLog.gets).toEqual([]);
  });
  it('夹具配置 -> eval_freeze_real_only', async () => {
    const env = cliEnv();
    expect((await env.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await env.run([
      ...['eval-freeze', '--config', CONFIG, '--questions', '/q', '--control-script', '/c'],
      ...['--spec', '/s', '--out-dir', '/o'],
    ]);
    expect(`${r.code}|${r.err.includes('eval_freeze_real_only')}`).toBe('3|true');
  });
  it('受控目录与配置都在仓外的常规布局(输出与输入同在一个受控目录下)可用', async () => {
    const f = await freezeWorld();
    const r = await f.freeze({ '--out-dir': IN });
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(f.w.mem.exists(`${IN}/EVAL.lock.json`)).toBe(true);
    expect(CONFIG_PATH.startsWith(CTL)).toBe(true);
  });
});
