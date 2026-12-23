export declare const TRACKED_DIRS: readonly string[];
export declare function runPackCheck(
  argv: readonly string[],
  io: {
    pkgRoot: string;
    rulesPath: string;
    readFile: (path: string) => Uint8Array;
    lsFiles: (dirs: readonly string[]) => string[];
    out: (line: string) => void;
    err: (line: string) => void;
  },
): number;
