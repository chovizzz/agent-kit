export declare function parseInstall(md: string): {
  steps: Map<string, string>;
  edits: Map<string, string>;
  nowalk: Set<string>;
  manual: Set<string>;
  problems: string[];
};
export declare function syncProblems(
  md: string,
  o?: {
    plan?: Record<string, Record<string, readonly string[]>>;
    harnessDone?: readonly string[];
    noWalk?: readonly string[];
    edits?: Record<string, unknown>;
  },
): string[];
export declare function resolve(text: string, subs: Record<string, string>): string;
export declare function subsFrom(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string>;
