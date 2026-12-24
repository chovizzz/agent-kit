export declare const PLAN: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
export declare const HARNESS_DONE: readonly string[];
export declare const NO_WALK: readonly string[];
export declare const EDITS: Readonly<
  Record<string, Readonly<{ kind: 'replace'; find: string } | { kind: 'append' }>>
>;
export declare const PLACEHOLDERS: readonly string[];
