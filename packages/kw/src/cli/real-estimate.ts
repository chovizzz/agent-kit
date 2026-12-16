/**
 * 红提交骨架(S5.3b-1):类型正确、行为未实现。实现见绿提交。
 */
import type { ValidatedConfig } from '../config/types.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import type { Clock } from '../ports/fs.js';

export type EstimateEnv = {
  fs: ReadOnlyFs;
  clock: Clock;
  uid: number;
  toolRepoRoot: string;
  lockPin: string;
};

export type EstimateHost = {
  env: Readonly<Record<string, string | undefined>>;
  fs: ReadOnlyFs;
  clock: Clock;
  uid: number;
  toolRepoRoot: string;
};

export type RealEstimateResult = { fields: Record<string, unknown>; exit: 0 | 4 };

export function assertEstimateEnvKeys(_env: object): void {
  throw new Error('not_implemented');
}

export function estimateRealCorpus(
  _env: EstimateEnv,
  _cfg: ValidatedConfig,
  _configPath: string,
): Promise<RealEstimateResult> {
  return Promise.reject(new Error('not_implemented'));
}

export function runRealEstimate(
  _host: EstimateHost,
  _cfg: ValidatedConfig,
  _configPath: string,
): Promise<RealEstimateResult> {
  return Promise.reject(new Error('not_implemented'));
}
