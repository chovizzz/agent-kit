export declare const KW_TAG_RE: RegExp;
export declare const KW_TAG_PREFIX: 'kw-v';
export declare const MAIN_REF: 'origin/main';
export declare function kwTagVersion(tag: unknown): string | null;
export declare function toolVersionOf(source: string): string | null;
export declare function preflightProblems(input: {
  tag: string;
  commit: string;
  head: string | 'error';
  onMain: boolean | 'error';
  packageJsonText: string | null;
  versionsSource: string | null;
}): string[];
export declare function tgzProblems(input: {
  tag: string;
  tgz: Uint8Array;
  expectedSha256: string | undefined;
}): { problems: string[]; sha256: string };
