export declare function runCheckKwPublish(
  argv: readonly string[],
  io: {
    pkgRoot: string;
    readFile: (path: string) => Uint8Array;
    gitHead: () => string;
    isAncestor: (commit: string, ref: string) => boolean;
    out: (line: string) => void;
    err: (line: string) => void;
  },
): number;
