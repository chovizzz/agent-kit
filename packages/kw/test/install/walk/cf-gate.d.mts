export declare const CF_SWITCH: 'KW_WALK_CF';
export declare const CF_VARS: Readonly<Record<string, RegExp>>;
export declare function cfGate(
  env: Readonly<Record<string, string | undefined>>,
): { kind: 'on' } | { kind: 'off' } | { kind: 'bad'; reason: string; names: string[] };
