export declare const CF_STEPS: readonly string[];
export declare const CF_REVOKE_STEPS: readonly string[];
export declare function setupResultProblem(
  text: string,
  want: { mode: 'rerun' } | { mode: 'revoke'; tokenId: string },
): string | null;
