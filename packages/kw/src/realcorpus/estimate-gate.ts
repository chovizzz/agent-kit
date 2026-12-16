/**
 * 红提交骨架(S5.3b-1):类型正确、行为未实现。实现见绿提交。
 */
import type { ValidatedConfig } from '../config/types.js';
import type { FsPort } from '../ports/fs.js';
import type { VerifiedCorpus } from './verified-corpus.js';

export type RealEstimateGateInput = {
  cfg: ValidatedConfig;
  configPath: string;
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  lockPin: string;
};

declare const EST_PASS: unique symbol;
export type RealEstimatePass = {
  readonly [EST_PASS]: true;
  readonly cfg: ValidatedConfig;
  readonly corpus: VerifiedCorpus;
  readonly scan: ValidatedConfig['egress']['scan'];
};

export const isRealEstimatePass = (_x: unknown): _x is RealEstimatePass => false;

export function assertRealEstimateGate(_i: RealEstimateGateInput): Promise<RealEstimatePass> {
  return Promise.reject(new Error('not_implemented'));
}
