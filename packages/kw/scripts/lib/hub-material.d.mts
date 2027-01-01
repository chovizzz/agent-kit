import type { ScanRules } from './pack-gate.mjs';

export declare const HUB_NAMESPACE: 'agent-kit';
export declare const HUB_NAME: 'kw';
export declare const HUB_OWNER: { readonly kind: 'user'; readonly login: string };
export declare const HUB_CAPABILITIES: readonly string[];
export declare const HUB_CLIENTS: readonly string[];
export declare const HUB_UPDATE_FILES: readonly string[];
export declare const HUB_FILES: readonly string[];
export declare function hubFiles(firstRegistration?: boolean): readonly string[];
export type HubRegistry = {
  publishedIntegrity: (version: string) => string | null;
  tagCommit: (version: string) => string | null;
};
export declare const HUB_REGISTRY_URL: string;
export declare const HUB_REPO_URL: string;
export declare function npmViewArgs(version: string, cacheDir: string): string[];
export declare function lsRemoteArgs(version: string): string[];
export declare function assertReleaseVersion(version: string): void;
export declare function materialDir(version: string): string;
export declare function readPublishedTgz(tgz: Uint8Array): {
  skill: Buffer;
  pkg: Record<string, unknown>;
};
export declare function parseSkillFrontmatter(text: string): { name: string; description: string };
export declare function buildMaterial(input: {
  tgz: Uint8Array;
  version: string;
  commit: string;
  firstRegistration?: boolean;
}): Map<string, Buffer>;
export declare function publishedProblems(
  tgz: Uint8Array,
  version: string,
  registry: Pick<HubRegistry, 'publishedIntegrity'>,
): string[];
export declare function tagCommitFromLsRemote(text: string, version: string): string | null;
export declare function checkMaterial(input: {
  files: ReadonlyMap<string, Uint8Array>;
  tgz: Uint8Array;
  version: string;
  registry: HubRegistry;
  rules: ScanRules;
  firstRegistration?: boolean;
}): { ok: boolean; problems: string[] };
export declare function skillNameCollisions(names: readonly string[]): string[];
