import { canonicalJson } from '../../src/util/hash.js';
import { CONFIG_PATH, CTL, DATA_DIR, estimateWorld, realYaml } from './real-estimate-env.js';
import type { World } from './real-estimate-env.js';

/**
 * KW5 C8(CONTRACT §26):`kw eval-freeze` / `kw budget-total` 的端到端世界。合成真语料 + 真 YAML 配置(走真实 `readConfig`),
 * 题集、对照脚本与冻结说明放在仓外的受控目录。全部合成值;题目与标准值里带金丝雀,断言它们从不出现在输出里。
 */
export const Q_CANARY = 'question-canary-marker';
export const A_CANARY = 'answer-canary-marker';
export const IN = `${CTL}/frz`;
export const FROZEN = `${CTL}/frozen`;
export const LOCK = `${FROZEN}/EVAL.lock.json`;
export const DIGEST = `${FROZEN}/EVAL.lock.sha256`;
export const ANSWER_MODEL = 'm-ans';

type Expect = { kind: string; fact_key?: string; value?: string };
export type Q = { id: string; question: string; expect: Expect };
export const questionsOf = (): Q[] => [
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `a${i}`,
    question: `${Q_CANARY} 应答 ${i}?`,
    expect: { kind: 'answer', fact_key: `repo/Key${i}/owner`, value: `${A_CANARY}-${i}` },
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    id: `r${i}`,
    question: `${Q_CANARY} 拒答 ${i}?`,
    expect: { kind: 'refuse' },
  })),
  {
    id: 'c0',
    question: `${Q_CANARY} 冲突 0?`,
    expect: { kind: 'conflict', fact_key: 'repo/KeyC/marker' },
  },
];
export const specOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kw_eval_freeze_spec: 1,
  scoring_version: 2,
  provenance: 'owner_confirmed_real',
  thresholds: {
    wrong_current_max: 0,
    should_refuse_answered_max: 0,
    conflict_missed_max: 0,
    kind_mismatch_max: 0,
    key_fact_dropped_max: 0,
    answer_rate_min: 0.5,
    citation_support_min: 0.9,
  },
  arms: { model_id: ANSWER_MODEL, budget: { max_read_chars: 1000, max_tool_calls: 4 } },
  ...over,
});

export type FreezeWorld = {
  w: World;
  /** 改写输入(不给 = 合法缺省)。 */
  put(o: { questions?: unknown; spec?: unknown; script?: string }): void;
  argv(over?: Record<string, string | undefined>): string[];
  freeze(over?: Record<string, string | undefined>): ReturnType<World['run']>;
};

const replaced = (t: string, a: string, b: string): string => {
  if (!t.includes(a)) throw new Error(`yaml fragment missing: ${a}`);
  return t.replace(a, b);
};

export async function freezeWorld(
  o: { attributes?: string; allowEnv?: readonly string[] } = {},
): Promise<FreezeWorld> {
  const w = await estimateWorld({ protectedPresent: true });
  const withAttrs = replaced(
    realYaml(w.s),
    'attributes: [owner]',
    `attributes: [${o.attributes ?? 'owner, marker'}]`,
  );
  w.mem.overwrite(
    CONFIG_PATH,
    replaced(withAttrs, '    curate: m-c\n', `    curate: m-c\n    answer: ${ANSWER_MODEL}\n`),
  );
  let n = 0;
  Object.assign(w.host, { proc: { newNonce: () => `n${++n}` } });
  w.mem.mkdirp(IN, 0o700);
  const write = (name: string, text: string): void => {
    const p = `${IN}/${name}`;
    if (w.mem.exists(p)) w.mem.overwrite(p, text);
    else w.mem.writeFile(p, text, 0o600);
  };
  const put: FreezeWorld['put'] = (x) => {
    write('questions.json', JSON.stringify({ questions: x.questions ?? questionsOf() }));
    write('spec.json', JSON.stringify(x.spec ?? specOf()));
    write('control-script.json', x.script ?? '{"script":[]}');
  };
  put({});
  const argv: FreezeWorld['argv'] = (over = {}) => {
    const flags: Record<string, string | undefined> = {
      '--config': CONFIG_PATH,
      '--questions': `${IN}/questions.json`,
      '--control-script': `${IN}/control-script.json`,
      '--spec': `${IN}/spec.json`,
      '--out-dir': FROZEN,
      ...over,
    };
    const given = Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : [k, v]));
    return ['eval-freeze', ...given, '--json'];
  };
  return { w, put, argv, freeze: (over) => w.run(argv(over)) };
}

/** 写一份规范 JSON 文件(存在则覆盖)。 */
export const canonicalText = (x: unknown): string => `${canonicalJson(x)}\n`;

export const reportSha = (w: World, kind: 'build' | 'eval'): string => {
  const re = new RegExp(`^estimate-${kind}-([0-9a-f]{64})\\.json$`);
  const hit = w.mem.list(`${DATA_DIR}/eval`).flatMap((n) => {
    const m = re.exec(n);
    return m === null ? [] : [m[1] as string];
  });
  if (hit.length !== 1) throw new Error(`${kind} reports: ${hit.length}`);
  return hit[0] as string;
};

/** 冻结 -> build 估算落盘 -> eval 估算落盘;返回两份计划摘要(`--release` 可选)。 */
export async function estimated(f: FreezeWorld): Promise<{ build: string; eval: string }> {
  const { w } = f;
  const ok = async (argv: string[]): Promise<void> => {
    const r = await w.run(argv);
    if (r.code !== 0) throw new Error(`${argv[0] ?? ''}: ${r.err}`);
  };
  await ok(f.argv());
  await ok(['build', '--estimate', '--write-report', '--config', CONFIG_PATH, '--json']);
  const build = reportSha(w, 'build');
  await ok([...evalEstimateArgv(build), '--write-report']);
  return { build, eval: reportSha(w, 'eval') };
}

export const evalEstimateArgv = (build: string): string[] => [
  ...['eval', '--estimate', '--config', CONFIG_PATH, '--json'],
  ...['--questions', `${IN}/questions.json`, '--eval-lock', LOCK, '--eval-lock-sha256', DIGEST],
  ...['--build-plan-sha256', build],
];
