export declare const MAIN_SURFACE_EXACT: readonly string[];
export declare const MAIN_SURFACE_PREFIXES: readonly string[];
export declare const MAIN_SURFACE_PATTERNS: readonly RegExp[];
export declare const CI_FREEZE_STEP: string;
export declare const CI_PATH: string;
export declare function mainSurfaceHits(changed: readonly string[]): string[];
export declare function ciFreezeStepBlock(text: string): string | null;
export declare function mainDiffProblems(input: {
  changed: readonly string[];
  ciBase?: string;
  ciHead?: string;
}): string[];
export declare function mainUntouchedViolations(
  relDir: string,
  text: string,
  name?: string,
): string[];
export declare function workflowMainViolations(text: string): string[];
