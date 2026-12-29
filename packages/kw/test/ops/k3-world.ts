/** k=3 脚本用例的合成命令行与报告(全部是自造取值)。 */
import type { K3Exit, K3Expected } from '../../ops/lib/eval-k3.mjs';

export const EXPECTED: K3Expected = {
  release_id: 'rel-1',
  release_sha256: 'a'.repeat(64),
  lock_sha256: 'b'.repeat(64),
};
export const SUMMARY = '/w/summary.json';
export const REPORTS = [1, 2, 3].map((k) => `/w/out/report.k${k}.json`);

export type ArgvOver = {
  shell?: (a: string[]) => string[];
  child?: (a: string[]) => string[];
};
export function argvOf(o: ArgvOver = {}): string[] {
  const shell = [
    ...['--samples', '/w/samples.txt', '--config', '/w/kw.yaml', '--external-out', '/w/out'],
    ...['--run-id', 'ev', '--registry-root', '/w/reg'],
    ...['--k3-entry', '/w/kw.mjs', '--k3-summary', SUMMARY],
    ...['--k3-release-sha256', EXPECTED.release_sha256],
    ...['--k3-lock-sha256', EXPECTED.lock_sha256],
  ];
  const child = [
    ...['eval', '--release', EXPECTED.release_id, '--run-id', 'ev', '--registry-root', '/w/reg'],
    ...['--out', '/w/out/report.json', '--eval-max-tokens', '100'],
  ];
  return ['leak-scan', 'run', ...(o.shell ?? same)(shell), '--', ...(o.child ?? same)(child)];
}
const same = (a: string[]): string[] => a;
/** 改 / 删一个 `--旗标 值`。 */
export const setFlag =
  (name: string, value: string | null) =>
  (a: string[]): string[] => {
    const at = a.indexOf(name);
    if (at < 0) throw new Error(`no ${name}`);
    return a.toSpliced(at, 2, ...(value === null ? [] : [name, value]));
  };

export const GOOD_GATES = {
  wrong_current: 0,
  should_refuse_answered: 0,
  conflict_missed: 0,
  kind_mismatch: 0,
  answer_rate: 0.75,
  citation_support: 1,
  answered_any: 3,
  sample_complete: 4,
};
export type GateValues = { [K in keyof typeof GOOD_GATES]: number | null };
export const LIMITS: Record<keyof GateValues, number> = {
  wrong_current: 0,
  should_refuse_answered: 0,
  conflict_missed: 0,
  kind_mismatch: 0,
  answer_rate: 0.5,
  citation_support: 0.9,
  answered_any: 1,
  sample_complete: 4,
};
const UPPER = new Set<string>([
  'wrong_current',
  'should_refuse_answered',
  'conflict_missed',
  'kind_mismatch',
]);
export const okGate = (name: keyof GateValues, observed: number | null): boolean =>
  observed !== null && (UPPER.has(name) ? observed <= LIMITS[name] : observed >= LIMITS[name]);

export type Report = Record<string, unknown> & {
  verdict: {
    passed: boolean;
    gates: Array<{ name: string; status: string; observed: number | null; limit: number | null }>;
  };
};
/** 一份与闸值自洽的报告。 */
export function reportOf(run_id: string, over: Partial<GateValues> = {}): Report {
  const v: GateValues = { ...GOOD_GATES, ...over };
  const gates = (Object.keys(v) as Array<keyof GateValues>).map((name) => ({
    name,
    status: okGate(name, v[name]) ? 'pass' : 'fail',
    observed: v[name],
    limit: LIMITS[name],
  }));
  return {
    kw_eval_report: 1,
    run_id,
    ...EXPECTED,
    prompt_version: 'p:1',
    identity_source: 'real',
    snapshot_id: 'snap-1',
    scoring_version: 2,
    plan_sha256: 'c'.repeat(64),
    quota_id: 'd'.repeat(64),
    terminal: 'completed',
    identity_proof: 'ok',
    verdict: { passed: gates.every((g) => g.status === 'pass'), gates },
    sample_size: 4,
    model_failures: [],
  };
}
/** 外壳在这份报告下的一行结论与退出。 */
export function exitOf(report: Report, over: Record<string, unknown> = {}): K3Exit {
  const line = {
    outcome: 'passed',
    run_id: report['run_id'],
    seal_id: 's',
    pass_sha256: 'e'.repeat(64),
    child_exit_code: report.verdict.passed ? 0 : 5,
    registry: 'recorded',
    ...over,
  };
  return { code: 0, signal: null, stdout: `${JSON.stringify(line)}\n` };
}
