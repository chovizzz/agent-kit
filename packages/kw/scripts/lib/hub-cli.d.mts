import type { HubRegistry } from './hub-material.mjs';

export declare function runHubMaterial(
  argv: readonly string[],
  io: {
    rulesPath: string;
    readFile: (path: string) => Uint8Array;
    listDir: (path: string) => { name: string; isFile: boolean }[] | null;
    makeDir: (path: string) => void;
    writeNewFile: (path: string, bytes: Uint8Array) => void;
    registry: HubRegistry;
    out: (line: string) => void;
    err: (line: string) => void;
  },
): number;
