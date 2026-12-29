export declare const K3_RUNS: 3;
export declare const K3_NOTE: string;
export declare class K3Usage extends Error {
  readonly reason: string;
}
export type K3Expected = { release_id: string; release_sha256: string; lock_sha256: string };
export type K3Run = { run_id: string; report: string; args: string[] };
export type K3Plan = { entry: string; summary: string; expected: K3Expected; runs: K3Run[] };
export type K3Exit = {
  code: number | null;
  signal: string | null;
  stdout: string;
  error_code?: string | null;
};
export type K3Fact =
  | {
      run_id: string;
      state: 'incomplete';
      reason: string;
      exit_code: number | null;
      error_code: string | null;
    }
  | {
      run_id: string;
      state: 'complete';
      verdict: 'pass' | 'fail';
      gates: Record<string, { observed: number | null; ok: boolean }>;
      same: Record<string, unknown>;
      model_failures: Record<string, number>;
    };
export type K3Summary = {
  verdict: 'pass' | 'fail';
  complete: boolean;
  reasons: string[];
  worst_run_id: string | null;
  worst_gates: Record<string, { observed: number | null; passed: boolean }> | null;
  runs: Record<string, unknown>[];
};
export type K3Io = {
  exists: (path: string) => boolean;
  readReport: (path: string) => string | null;
  writeSummary: (path: string, text: string) => void;
  run: (entry: string, args: string[]) => Promise<K3Exit>;
  aborted: () => boolean;
  out: (text: string) => void;
  err: (line: string) => void;
};
export declare function planK3(argv: readonly string[]): K3Plan;
export declare function factOf(
  run: Pick<K3Run, 'run_id'>,
  expected: K3Expected,
  got: K3Exit & { aborted: boolean; report: string | null },
): K3Fact;
export declare function summarizeK3(facts: readonly K3Fact[]): K3Summary;
export declare function runEvalK3(argv: readonly string[], io: K3Io): Promise<number>;
