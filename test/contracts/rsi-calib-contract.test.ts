/**
 * §21.25 a2:模拟常量(R21-25.6)、验收口径(R21-25.7)、命令面(R21-25.5)、记录期(R21-25.8)、`would_adopt`(R21-25.9)的契约一致性。
 * 文档常量表 ↔ 代码双向逐项一致;常量值钉死(计划 §6 / §12 的缺省值);R21-7.1 现值与判定开关不变。
 * 变异锚点(表由主代理出):`constant_doc_drift`、`calib_bound_caps_loosened`、`calib_power_target_lowered`、`calib_reps_reduced`、`calib_constant_unfrozen`。
 */
import { describe, expect, it } from 'vitest';
import * as R from '../../src/contracts/rsi.js';
import { FULL, tableAfter, ticks } from './r21-w0-doc.js';

const SEC25 = FULL.slice(FULL.indexOf('### 21.25 '));
const TABLE = tableAfter(SEC25, '<!-- V15-CALIB-CONSTANTS -->');
const DEFAULT = '缺省值,V1.5 报告后在场确认';
const ASSUMPTION = '新增假设,待 V1.5 报告在场确认';
const STRUCT = '结构常量(新增)';
const exportsOf = (): Record<string, unknown> => R as unknown as Record<string, unknown>;
const clause = (id: string): string => {
  const i = SEC25.indexOf(`- ${id} `);
  expect(i, id).toBeGreaterThanOrEqual(0);
  const j = SEC25.indexOf('\n- R21-25.', i + 1);
  return SEC25.slice(i, j < 0 ? undefined : j);
};

describe('R21-25.6 模拟常量:文档表 ↔ 代码双向一致', () => {
  const rows = TABLE.map((r) => ({
    name: ticks(r[0] ?? '')[0] as string,
    value: JSON.parse(ticks(r[1] ?? '')[0] as string) as unknown,
    status: r[2] as string,
  }));

  it('R21-25.6 表里每个常量都在代码里且值逐项相等(深比较)', () => {
    expect(rows.length).toBeGreaterThanOrEqual(30); // 防解析静默变空
    for (const r of rows) {
      expect(r.name in exportsOf(), r.name).toBe(true);
      expect(exportsOf()[r.name], r.name).toEqual(r.value);
    }
    expect(new Set(rows.map((r) => r.name)).size).toBe(rows.length);
  });

  it('R21-25.6 代码里每个 RSI_CALIB_* 常量(及评估日志文件名)都在表里(多一个 / 少一个 → 红)', () => {
    const inCode = Object.keys(exportsOf())
      .filter((k) => /^RSI_CALIB_/.test(k) || k === 'RSI_EVAL_JOURNAL_FILE')
      .sort();
    expect(rows.map((r) => r.name).sort()).toEqual(inCode);
  });

  it('R21-25.6 状态列只取三种;封顶值是唯一的「新增假设」,且契约文字如实标注', () => {
    for (const r of rows) expect([DEFAULT, ASSUMPTION, STRUCT], r.name).toContain(r.status);
    expect(rows.filter((r) => r.status === ASSUMPTION).map((r) => r.name)).toEqual([
      'RSI_CALIB_BOUND_CAPS',
    ]);
    expect(clause('R21-25.6')).toContain('封顶值契约原先没有,是新增假设,待 V1.5 报告在场确认');
    expect(clause('R21-25.6')).toContain('缺省值,V1.5 报告后在场确认');
    // 结构常量(文件名 / 枚举 / 版本)没有被误标成「缺省值」
    for (const n of [
      'RSI_CALIB_CRITERIA',
      'RSI_CALIB_MODEL_BOUNDARIES',
      'RSI_CALIB_VERDICTS',
      'RSI_CALIB_CRITERION_STATUSES',
      'RSI_CALIB_VERSION',
      'RSI_CALIB_REPORT_FILE',
      'RSI_EVAL_JOURNAL_FILE',
    ])
      expect(rows.find((r) => r.name === n)?.status, n).toBe(STRUCT);
  });

  it('R21-25.6 数值钉死(计划 §6 / §12 的缺省值;改值须走契约修订)', () => {
    expect(R.RSI_CALIB_POWER_TARGET).toBe(0.8);
    expect(R.RSI_CALIB_POWER_REFERENCE).toEqual([0.5, 0.9]);
    expect(R.RSI_CALIB_COMMON_CLUSTER_TOP).toBe(5);
    expect(R.RSI_CALIB_COMMON_CLUSTER_MIN_RATE).toBe(0.1);
    expect(R.RSI_CALIB_MIN_POWERED_CLUSTERS).toBe(1);
    expect(R.RSI_CALIB_BOUND_CAPS).toEqual({ c1_rr: 1.3, c2_gmr: 1.3, c3_rr: 1.5 });
    expect(R.RSI_CALIB_C3_EVENTS_RANGE).toEqual([30, 60]);
    expect(R.RSI_CALIB_HIDDEN_HARM_GRID).toEqual([1.1, 1.2, 1.3]);
    expect(R.RSI_CALIB_REPS).toBe(4000);
    expect(R.RSI_CALIB_CP_CONFIDENCE).toBe(0.95);
    expect(R.RSI_CALIB_FALSE_ADOPT_MAX).toBe(0.05);
    expect(R.RSI_CALIB_FALSE_ADOPT_BATCH).toEqual({ size: 100, max: 5 });
    expect(R.RSI_CALIB_ROLLBACK_SHARE_MIN).toBe(0.5);
    expect(R.RSI_CALIB_RECORD_DAYS).toBe(30);
    expect(R.RSI_CALIB_MIN_OBSERVED_SESSIONS).toBe(150);
    expect(R.RSI_CALIB_MIN_RANDOM_DAYS).toBe(10);
    expect(R.RSI_CALIB_NEG_CONTROL_MAX_SIG).toBe(0.1);
    expect(R.RSI_CALIB_SPLIT_SPEARMAN_MIN).toBe(0.5);
    expect(R.RSI_CALIB_MCAR_P_MIN).toBe(0.05);
    expect(R.RSI_CALIB_POWER_PROBE).toEqual({
      sessions_per_arm: 120,
      control_rate: 0.3,
      true_rr: 0.5,
      reps: 4000,
      min_detect: 0.5,
    });
    expect(R.RSI_CALIB_SEED_NAMESPACE).toBe('rsi-calib-v1');
    expect(R.RSI_CALIB_VERSION).toBe(1);
  });

  it('R21-25.6 常量彼此自洽:封顶高于目标界限、C3 门槛在值域内、自检重复次数 = 重复次数、批规则与 R21-7.12 同', () => {
    expect(R.RSI_CALIB_BOUND_CAPS.c1_rr).toBeGreaterThan(R.RSI_PROTECT_BOUNDS.c1_rr);
    expect(R.RSI_CALIB_BOUND_CAPS.c2_gmr).toBeGreaterThan(R.RSI_PROTECT_BOUNDS.c2_gmr);
    expect(R.RSI_CALIB_BOUND_CAPS.c3_rr).toBeGreaterThan(R.RSI_PROTECT_BOUNDS.c3_rr);
    const [lo, hi] = R.RSI_CALIB_C3_EVENTS_RANGE;
    expect(R.RSI_MIN_CONTROL_EVENTS_C3).toBeGreaterThanOrEqual(lo);
    expect(R.RSI_MIN_CONTROL_EVENTS_C3).toBeLessThanOrEqual(hi);
    expect(R.RSI_CALIB_POWER_PROBE.reps).toBe(R.RSI_CALIB_REPS);
    expect(R.RSI_CALIB_POWER_PROBE.true_rr).toBeLessThan(R.RSI_RR_BETTER_UPPER);
    expect(R.RSI_CALIB_POWER_PROBE.sessions_per_arm).toBe(R.RSI_MAX_SESSIONS_PER_ARM);
    expect(R.RSI_CALIB_FALSE_ADOPT_BATCH.max / R.RSI_CALIB_FALSE_ADOPT_BATCH.size).toBe(
      R.RSI_CALIB_FALSE_ADOPT_MAX,
    );
    expect(R.RSI_CALIB_MIN_CLUSTER_SESSIONS).toBe(R.RSI_MAX_SESSIONS_PER_ARM);
    expect(R.RSI_CALIB_POWER_TARGET).toBeGreaterThan(R.RSI_CALIB_POWER_REFERENCE[0]);
    expect(R.RSI_CALIB_POWER_TARGET).toBeLessThan(R.RSI_CALIB_POWER_REFERENCE[1]);
  });

  it('R21-25.6 对象与数组常量全部冻结(写入即抛错)', () => {
    for (const k of [
      'RSI_CALIB_POWER_REFERENCE',
      'RSI_CALIB_BOUND_CAPS',
      'RSI_CALIB_C3_EVENTS_RANGE',
      'RSI_CALIB_HIDDEN_HARM_GRID',
      'RSI_CALIB_FALSE_ADOPT_BATCH',
      'RSI_CALIB_POWER_PROBE',
      'RSI_CALIB_CRITERIA',
      'RSI_CALIB_MODEL_BOUNDARIES',
      'RSI_CALIB_CRITERION_STATUSES',
      'RSI_CALIB_VERDICTS',
    ]) {
      const v = exportsOf()[k] as object;
      expect(Object.isFrozen(v), k).toBe(true);
    }
    expect(() => {
      (R.RSI_CALIB_BOUND_CAPS as { c1_rr: number }).c1_rr = 9;
    }).toThrow();
  });

  it('R21-25.6 不改 R21-7.1 现值与判定开关(只增不改的钉死)', () => {
    expect(R.RSI_MIN_CONTROL_EVENTS).toBe(15);
    expect(R.RSI_MIN_CONTROL_EVENTS_C3).toBe(30);
    expect(R.RSI_MAX_RR_CI_WIDTH).toBe(0.6);
    expect(R.RSI_MAX_SESSIONS_PER_ARM).toBe(120);
    expect(R.RSI_MAX_CANARY_DAYS).toBe(90);
    expect(R.RSI_PERMUTATIONS).toBe(2000);
    expect(R.RSI_ALPHA_BETTER).toBe(0.05);
    expect(R.RSI_RR_BETTER_UPPER).toBe(0.7);
    expect(R.RSI_ALPHA_WORSE_TOTAL).toBe(0.1);
    expect(R.RSI_ALPHA_BETTER_LOOK).toBe(0.025);
    expect(R.RSI_LOOK_EVERY).toBe(10);
    expect(R.RSI_TOOLCALL_DROP_SUSPECT).toBe(0.4);
    expect(R.RSI_PROTECT_BOUNDS).toEqual({
      c1_rr: 1.15,
      c2_gmr: 1.15,
      c3_rr: 1.25,
      c4_canary_bytes: 1536,
      c5_rr: 1.15,
      c6_pp: 5,
    });
    expect(R.RSI_DECIDE_BETTER_ENABLED).toBe(false);
    // V1a 提相位 PR 起相位为 1;校准入口要求 V1.5,本块不提到 V1.5
    expect(R.RSI_AUTO_PHASE).toBe(1);
    expect(R.phaseAtLeast('V1.5')).toBe(false);
  });
});

describe('R21-25.7 验收口径:8 项判据与结论引擎', () => {
  it('R21-25.7 契约逐项点名 RSI_CALIB_CRITERIA 的每个 id(8 项,顺序固定),并写明「任一项不是 pass → decide_stays_closed」', () => {
    const c = clause('R21-25.7');
    expect(R.RSI_CALIB_CRITERIA).toHaveLength(8);
    let at = -1;
    for (const id of R.RSI_CALIB_CRITERIA) {
      const i = c.indexOf(`\`${id}\``);
      expect(i, id).toBeGreaterThan(at);
      at = i;
    }
    expect(c).toContain('`decide_stays_closed`');
    expect(c).toContain('任一项不是 `pass`');
  });

  it('R21-25.7 第二项以隐性损害网格判、严格无效果只报参考;统计事实(R-1 / R-2 / R-3)如实登记', () => {
    const c = clause('R21-25.7');
    expect(c).toContain('RSI_CALIB_HIDDEN_HARM_GRID');
    expect(c).toContain('严格无效果场景只报参考');
    expect(c).toContain('不得在 V1.5 里放宽判据');
  });

  it('R21-25.4 契约里的枚举 token 与代码枚举一致(结论 / 判据状态 / 报告内各枚举无漂移)', () => {
    const c = clause('R21-25.4');
    for (const v of R.RSI_CALIB_VERDICTS) expect(c, v).toContain(`\`${v}\``);
    for (const v of R.RSI_CALIB_CRITERION_STATUSES) expect(c, v).toContain(`\`${v}\``);
    for (const v of [
      'complete',
      'incomplete',
      'ok',
      'insufficient_history',
      'usable',
      'unusable',
      'inconclusive',
      'negligible',
      'non_negligible',
      'not_applicable',
      'breaker_clean',
    ])
      expect(c, v).toContain(`\`${v}\``);
    expect(c).toContain('RSI_CALIB_MODEL_BOUNDARIES');
  });
});

describe('R21-25.5 / R21-25.8 / R21-25.9 / R21-25.10 命令面、记录期、would_adopt、隐私', () => {
  it('R21-25.5 命令面:`rsi report --calibration` 只读,`rsi calibrate [--write]` 是新的写类命令;R21-12.1 零写入保持', () => {
    const c = clause('R21-25.5');
    expect(c).toContain('`rsi report --calibration [--json]` **只读**');
    expect(c).toContain('`rsi calibrate [--write]` 是**新的写类命令**');
    expect(c).toContain('默认干跑');
    expect(c).toContain('原子改名');
    expect(c).toContain('退出 64');
    expect(c).toContain('不新增稳定码');
    expect(c).toContain(`\`.state/rsi/${R.RSI_CALIB_REPORT_FILE}\``);
    // R21-12.1 原文未被改动:`rsi report` 仍在零写入清单里
    expect(FULL).toContain('- R21-12.1 `[V1]` `rsi auto status`、`rsi report`、`rsi show`');
  });

  it('R21-25.8 记录期口径:起点 = 首条非探针 treat / control 行;常量值与契约文字一致', () => {
    const c = clause('R21-25.8');
    expect(c).toContain('第一条**非探针**的 `treat` / `control` 行');
    expect(c).toContain('不以发版日');
    for (const n of [
      'RSI_CALIB_RECORD_DAYS',
      'RSI_CALIB_MIN_OBSERVED_SESSIONS',
      'RSI_CALIB_MIN_RANDOM_DAYS',
    ])
      expect(c, n).toContain(`\`${n}\``);
    expect(c).toContain('缺省值,V1.5 报告后在场确认');
  });

  it('R21-25.9 would_adopt:只在附录写入后由离线重放得出,记录期里不实时产生;附录未写入恒为 null', () => {
    const c = clause('R21-25.9');
    expect(c).toContain('离线重放');
    expect(c).toContain('不得在记录期里实时产生');
    expect(c).toContain('恒为 `null`');
    expect(c).toContain('不可判');
  });

  it('R21-25.10 数据与隐私:真实信号只在本机、公开仓库只放合成夹具', () => {
    const c = clause('R21-25.10');
    expect(c).toContain('只在本机读');
    expect(c).toContain('合成');
    expect(c).toContain('聚类短哈希');
  });

  it('R21-25.11 订正登记:本节不取代任何既有条款,R21-7.1 现值与 R21-12.1 不变', () => {
    const c = clause('R21-25.11');
    expect(c).toContain('不取代任何既有条款');
    expect(c).toContain('R21-12.1 不变');
    expect(SEC25).toContain('不改 R21-7.1 的任何现值');
    expect(SEC25).toContain('`RSI_DECIDE_BETTER_ENABLED` 恒为假不变');
  });
});
