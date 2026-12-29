export declare const KW_PACKAGE_NAME: '@chovizzz/kw';
export declare const BIN_ENTRY: 'bin/kw.mjs';
export declare const FIXED_ENTRIES: readonly string[];
export declare const BUNDLED_PREFIX: 'node_modules/yaml/';
export declare const REQUIRED_RULE_IDS: readonly string[];
export declare class PackGateError extends Error {
  constructor(reason: string);
  readonly reason: string;
}
export declare function sha256Hex(bytes: Uint8Array): string;
export type TarEntry = { path: string; type: string; mode: number; data: Buffer };
export declare function readTarEntries(tgz: Uint8Array): TarEntry[];
export type ScanRules = {
  rules: { id: string; test: (t: string) => string[] }[];
  allow: { rule: string; path_prefix: string; sha256_prefix16: string }[];
};
export declare function parseScanRules(text: string): ScanRules;
export declare function scanEntry(rs: ScanRules, path: string, text: string): string[];
export declare const WORKER_ENTRY: 'worker/index.ts';
export declare const WORKER_DIST: 'dist-worker';
export type ExpectedSets = {
  dist: Set<string>;
  worker: Set<string>;
  synthetic: Set<string>;
  skill: Set<string>;
};
export declare function workerProgram(
  tracked: readonly string[],
  readSource: (path: string) => string,
  parseImports: (fileName: string, text: string) => string[],
): Set<string>;
export declare function expectedSets(input: {
  tracked: readonly string[];
  buildConfig: unknown;
  workerConfig: unknown;
  readSource: (path: string) => string;
  parseImports: (fileName: string, text: string) => string[];
}): ExpectedSets;
export declare function checkPack(input: {
  tgz: Uint8Array;
  expectedSha256: string | undefined;
  expected: ExpectedSets;
  rules: ScanRules;
}): { ok: boolean; sha256: string; entries: number; problems: string[] };
