// k=3 真评测的纯逻辑(CONTRACT §26 第 5 条):参数推导、单次核对、取最差汇总,以及以注入 io 驱动的三次运行。
// 不读环境变量、不碰凭据、不起进程;真实 io 由 ops/kw-eval-k3.mjs 给。
// 结论口径与登记库的 `deriveAggregate` 一致:三次都完整且都通过才算通过,任何一次没有完成都按不通过计。

export const K3_RUNS = 3;
/** 汇总报告固定写的一句(不可配置、不可省略)。 */
// MUTATION-ANCHOR: M-EVALK3-NOTE(改掉 / 省略 -> 固定句用例红)
export const K3_NOTE = '门槛在看过首份产物之后改过(可答率 ≥0.50、引用支持率 0.90,其余错误类为 0)';

const RUN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CODE = /^[A-Za-z0-9_:-]{1,64}$/;
/** 会写进汇总的两个标识(提示词版本、快照 id)的形状。 */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BALANCE_WHY = 'protocol_error:http_402';

/** 固定门槛:名字 -> 方向与上 / 下限(`sample_complete` 的下限是本次题数)。 */
const GATES = Object.freeze({
  wrong_current: { dir: 'max', limit: 0 },
  should_refuse_answered: { dir: 'max', limit: 0 },
  conflict_missed: { dir: 'max', limit: 0 },
  kind_mismatch: { dir: 'max', limit: 0 },
  answer_rate: { dir: 'min', limit: 0.5, rate: true },
  citation_support: { dir: 'min', limit: 0.9, rate: true },
  answered_any: { dir: 'min', limit: 1 },
  sample_complete: { dir: 'min', limit: null },
});
const GATE_NAMES = Object.freeze(Object.keys(GATES));
/** 三次之间必须逐字相等的字段。 */
const SAME = Object.freeze([
  'plan_sha256',
  'quota_id',
  'prompt_version',
  'snapshot_id',
  'sample_size',
]);

export class K3Usage extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const isObj = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
const isAbs = (p) =>
  typeof p === 'string' &&
  p.length > 1 &&
  p.startsWith('/') &&
  !/[\x00-\x1f\x7f]/.test(p) &&
  p
    .slice(1)
    .split('/')
    .every((s) => s !== '' && s !== '.' && s !== '..');

/** 取恰好出现一次的 `--旗标 值` 的值的下标。 */
function valueAt(argv, name) {
  const at = argv.flatMap((a, k) => (a === name ? [k] : []));
  if (at.length === 0) throw new K3Usage(`missing ${name}`);
  if (at.length > 1) throw new K3Usage(`duplicate ${name}`);
  const v = argv[at[0] + 1];
  if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new K3Usage(`value ${name}`);
  return at[0] + 1;
}

/**
 * 命令行 = `leak-scan run <外壳旗标…> <本脚本旗标…> -- eval <评测旗标…>`(与 `kw-run-remote.sh` 起的入口同一形状)。
 * 本脚本旗标:`--k3-entry`(kw 入口)、`--k3-summary`、`--k3-release-sha256`、`--k3-lock-sha256`,其余原样透传;
 * 三次运行只改 run_id(外壳与子命令行同一个值)与 `--out`。
 */
export function planK3(argv) {
  if (argv[0] !== 'leak-scan' || argv[1] !== 'run') throw new K3Usage('command');
  const cut = argv.indexOf('--');
  if (cut < 0) throw new K3Usage('command');
  const shell = argv.slice(2, cut);
  const child = argv.slice(cut + 1);
  if (child[0] !== 'eval') throw new K3Usage('child');
  if ([...shell, ...child].some((t) => /^--[^=]*=/.test(t))) throw new K3Usage('equals_form');
  if (child.includes('--estimate') || child.includes('--write-report'))
    throw new K3Usage('estimate');
  const own = {};
  for (const name of ['--k3-entry', '--k3-summary', '--k3-release-sha256', '--k3-lock-sha256']) {
    const k = valueAt(shell, name);
    own[name] = shell[k];
    shell.splice(k - 1, 2);
  }
  const base = shell[valueAt(shell, '--run-id')];
  if (child[valueAt(child, '--run-id')] !== base) throw new K3Usage('run_id_mismatch');
  if (!RUN_ID.test(`${base}-k1`)) throw new K3Usage('value --run-id');
  const root = shell[valueAt(shell, '--registry-root')];
  if (child[valueAt(child, '--registry-root')] !== root)
    throw new K3Usage('registry_root_mismatch');
  const release_id = child[valueAt(child, '--release')];
  if (!RELEASE_ID.test(release_id) || release_id.includes('..'))
    throw new K3Usage('value --release');
  const out = child[valueAt(child, '--out')];
  if (!isAbs(out) || !out.endsWith('.json')) throw new K3Usage('value --out');
  for (const n of ['--k3-entry', '--k3-summary'])
    if (!isAbs(own[n])) throw new K3Usage(`value ${n}`);
  for (const n of ['--k3-release-sha256', '--k3-lock-sha256'])
    if (!HEX64.test(own[n])) throw new K3Usage(`value ${n}`);
  const put = (args, name, v) => args.with(valueAt(args, name), v);
  const runs = Array.from({ length: K3_RUNS }, (_, k) => {
    // MUTATION-ANCHOR: M-EVALK3-DISTINCT-RUN(三次用同一个 run_id / 同一份报告路径 -> 推导用例红)
    const run_id = `${base}-k${k + 1}`;
    const report = `${out.slice(0, -'.json'.length)}.k${k + 1}.json`;
    return {
      run_id,
      report,
      args: [
        'leak-scan',
        'run',
        ...put(shell, '--run-id', run_id),
        '--',
        ...put(put(child, '--run-id', run_id), '--out', report),
      ],
    };
  });
  const summary = own['--k3-summary'];
  if (runs.some((r) => r.report === summary)) throw new K3Usage('value --k3-summary');
  return {
    entry: own['--k3-entry'],
    summary,
    expected: {
      release_id,
      release_sha256: own['--k3-release-sha256'],
      lock_sha256: own['--k3-lock-sha256'],
    },
    runs,
  };
}

function parseJson(text) {
  try {
    const j = JSON.parse(text);
    return isObj(j) ? j : null;
  } catch {
    return null;
  }
}

/** 从报告里取八个闸,限值必须等于固定门槛,且状态要与观测值相符;不符给原因码。 */
function gatesOf(report) {
  const list = isObj(report.verdict) ? report.verdict.gates : undefined;
  if (!Array.isArray(list) || list.length !== GATE_NAMES.length) return 'gates';
  const got = {};
  for (const name of GATE_NAMES) {
    const hit = list.filter((g) => isObj(g) && g.name === name);
    if (hit.length !== 1) return 'gates';
    const { observed, limit, status } = hit[0];
    const want = GATES[name].limit ?? report.sample_size;
    // MUTATION-ANCHOR: M-EVALK3-LIMITS(不核限值 -> 换了门槛的题集也能写出固定句并判过)
    if (limit !== want) return 'thresholds_mismatch';
    // 比率在 0 到 1 之间,其余是计数
    const inDomain = GATES[name].rate
      ? typeof observed === 'number' && observed >= 0 && observed <= 1
      : Number.isSafeInteger(observed) && observed >= 0;
    if (observed !== null && !inDomain) return 'gates';
    const ok =
      observed !== null && (GATES[name].dir === 'max' ? observed <= want : observed >= want);
    if (status !== (ok ? 'pass' : 'fail')) return 'gates';
    got[name] = { observed, ok };
  }
  return got;
}

/** 一次运行的事实。`report` = 报告全文(没有 / 读不到 = null);不完整时只给原因码,不带报告内容。 */
export function factOf(run, expected, got) {
  const incomplete = (reason) => ({
    run_id: run.run_id,
    state: 'incomplete',
    reason,
    exit_code: got.code,
    error_code: got.error_code ?? null,
  });
  const report = got.report === null ? null : parseJson(got.report);
  const failures = report === null ? null : report.model_failures;
  // MUTATION-ANCHOR: M-EVALK3-BALANCE(不认 402 / 把它当普通失败 -> 余额不足后仍启动下一次)
  if (Array.isArray(failures) && failures.some((f) => isObj(f) && f.why === BALANCE_WHY))
    return incomplete('insufficient_balance');
  if (got.aborted) return incomplete('aborted');
  if (got.signal !== null || got.code !== 0) return incomplete('exit');
  const shell = parseJson(got.stdout);
  // MUTATION-ANCHOR: M-EVALK3-SHELL(不核外壳结论 -> 泄漏扫描没过 / 没写进登记库的运行被当成完整)
  if (
    shell === null ||
    shell.outcome !== 'passed' ||
    shell.run_id !== run.run_id ||
    shell.registry !== 'recorded' ||
    (shell.child_exit_code !== 0 && shell.child_exit_code !== 5)
  )
    return incomplete('shell');
  // MUTATION-ANCHOR: M-EVALK3-REPORT-MISSING(报告缺失当通过 / 跳过 -> 缺报告用例红)
  if (report === null) return incomplete('report_missing');
  if (report.kw_eval_report !== 1 || report.run_id !== run.run_id)
    return incomplete('run_mismatch');
  // MUTATION-ANCHOR: M-EVALK3-RELEASE(不核发布版 / 题集锁 -> 对别的版本跑的结果被算进来)
  if (
    report.release_id !== expected.release_id ||
    report.release_sha256 !== expected.release_sha256 ||
    report.lock_sha256 !== expected.lock_sha256
  )
    return incomplete('release_mismatch');
  // MUTATION-ANCHOR: M-EVALK3-IDENTITY(身份证明不是 ok / 不是真身份也算完整 -> 身份用例红)
  if (report.identity_source !== 'real' || report.identity_proof !== 'ok')
    return incomplete('identity');
  if (report.terminal !== 'completed') return incomplete('terminal');
  if (report.scoring_version !== 2) return incomplete('scoring_version');
  if (
    !HEX64.test(report.plan_sha256) ||
    !HEX64.test(report.quota_id) ||
    typeof report.prompt_version !== 'string' ||
    !LABEL.test(report.prompt_version) ||
    typeof report.snapshot_id !== 'string' ||
    !LABEL.test(report.snapshot_id) ||
    !Number.isSafeInteger(report.sample_size) ||
    report.sample_size < 1 ||
    !Array.isArray(failures) ||
    !failures.every((f) => isObj(f) && typeof f.why === 'string')
  )
    return incomplete('report_shape');
  const gates = gatesOf(report);
  if (typeof gates === 'string') return incomplete(gates);
  const passed = GATE_NAMES.every((n) => gates[n].ok);
  // 报告自己的结论、退出码与逐闸重算必须是同一个结论
  // MUTATION-ANCHOR: M-EVALK3-VERDICT-AGREE(只信报告的 passed -> 闸没过而结论写过的报告判过)
  if (report.verdict.passed !== passed || (shell.child_exit_code === 0) !== passed)
    return incomplete('verdict_mismatch');
  const whys = Object.create(null);
  for (const { why } of failures) {
    const k = CODE.test(why) ? why : 'other';
    whys[k] = (whys[k] ?? 0) + 1;
  }
  return {
    run_id: run.run_id,
    state: 'complete',
    verdict: passed ? 'pass' : 'fail',
    gates,
    same: Object.fromEntries(SAME.map((k) => [k, report[k]])),
    model_failures: whys,
  };
}

const failedGates = (f) => GATE_NAMES.filter((n) => !f.gates[n].ok).length;
/** 越大越差:没有完成 > 不通过(没过的闸越多越差)> 通过。 */
const badness = (f) =>
  f.state !== 'complete' ? GATE_NAMES.length + 1 : f.verdict === 'pass' ? 0 : failedGates(f);

/** 逐闸取三次里最差的观测值(null = 没有分母,最差)。只在完整的运行之间取。 */
function worstGates(done) {
  if (done.length === 0) return null;
  return Object.fromEntries(
    GATE_NAMES.map((n) => {
      const seen = done.map((f) => f.gates[n].observed);
      const observed = seen.includes(null)
        ? null
        : GATES[n].dir === 'max'
          ? Math.max(...seen)
          : Math.min(...seen);
      return [n, { observed, passed: done.every((f) => f.gates[n].ok) }];
    }),
  );
}

/** 取最差汇总(纯函数;与传入次序无关)。`facts` 少于三条 = 有运行没启动,按没有完成计。 */
export function summarizeK3(facts) {
  const rows = [...facts].sort((a, b) => (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0));
  const done = rows.filter((f) => f.state === 'complete');
  const reasons = new Set(rows.filter((f) => f.state !== 'complete').map((f) => f.reason));
  // MUTATION-ANCHOR: M-EVALK3-ALL-THREE(只看成功的几次 / 不足三次也判过 -> 缺一次用例与单调属性红)
  if (rows.length !== K3_RUNS) reasons.add('not_all_run');
  if (new Set(rows.map((f) => f.run_id)).size !== rows.length) reasons.add('run_id_reused');
  // MUTATION-ANCHOR: M-EVALK3-SAME(三次之间的计划 / 额度身份 / 快照 / 题数不核相等 -> 混跑用例红)
  if (done.some((f) => SAME.some((k) => f.same[k] !== done[0].same[k]))) reasons.add('runs_differ');
  const complete = reasons.size === 0;
  // MUTATION-ANCHOR: M-EVALK3-WORST(改成多数 / 任一次通过即过 -> 取最差用例与单调属性红)
  const passed = complete && rows.every((f) => f.verdict === 'pass');
  const worst = rows.reduce((w, f) => (w === null || badness(f) > badness(w) ? f : w), null);
  return {
    verdict: passed ? 'pass' : 'fail',
    complete,
    reasons: [...reasons].sort(),
    worst_run_id: worst === null ? null : worst.run_id,
    worst_gates: worstGates(done),
    runs: rows.map((f) =>
      f.state === 'complete'
        ? {
            run_id: f.run_id,
            state: f.state,
            verdict: f.verdict,
            gates: Object.fromEntries(GATE_NAMES.map((n) => [n, f.gates[n].observed])),
            ...f.same,
            model_failures: f.model_failures,
          }
        : { ...f },
    ),
  };
}

/** 退出码:0 三次都通过;5 三次都完成但有不通过;6 有没完成的 / 汇总没写成;2 参数错误。 */
export async function runEvalK3(argv, io) {
  let plan;
  try {
    plan = planK3(argv);
    // MUTATION-ANCHOR: M-EVALK3-STALE-REPORT(不查 -> 上一轮留下的同名报告被当成这一轮的)
    for (const p of [plan.summary, ...plan.runs.map((r) => r.report)])
      if (io.exists(p)) throw new K3Usage('output_exists');
  } catch (e) {
    io.err(`kw-eval-k3: ${e instanceof K3Usage ? e.reason : 'usage'}`);
    return 2;
  }
  const facts = [];
  for (const run of plan.runs) {
    if (io.aborted()) break;
    const got = await io.run(plan.entry, run.args);
    const fact = factOf(run, plan.expected, {
      ...got,
      aborted: io.aborted(),
      report: io.readReport(run.report),
    });
    facts.push(fact);
    // 没有完成就停:不补跑这一次,也不启动后面的;完成而不通过则继续,三次都要有结论
    // MUTATION-ANCHOR: M-EVALK3-STOP(没有完成仍继续 / 补跑 -> 停止用例的启动次数断言红)
    if (fact.state !== 'complete') break;
  }
  const s = summarizeK3(facts);
  const text = `${JSON.stringify({ kw_eval_k3: 1, note: K3_NOTE, ...plan.expected, ...s })}\n`;
  // 先落盘再输出:汇总没写成时不在屏幕上报结论
  try {
    io.writeSummary(plan.summary, text);
  } catch {
    io.err('kw-eval-k3: summary_write');
    return 6;
  }
  io.out(text);
  return s.verdict === 'pass' ? 0 : s.complete ? 5 : 6;
}
