import type { AcceptanceRecord } from './release-tag-core.mjs';
import type { Exec } from './release-tag-ports.mjs';

export const FIXED_SLUG: string;
export const CI_WORKFLOW_PATH: string;
export const GH_CWD: string;
export const REQUIRED_JOBS: readonly string[];
export function ghEnv(parentEnv: unknown): Record<string, string>;
export function parseGithubSlug(url: unknown): string | undefined;
export function createCiAcceptancePort(opts: {
  repoRoot: string;
  parentEnv: unknown;
  exec?: Exec;
}): { fetchAcceptance(sha: string): AcceptanceRecord | null };
