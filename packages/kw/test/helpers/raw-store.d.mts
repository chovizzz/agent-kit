/** 见 raw-store.mjs。同步实现;经容器的实现是同一组操作的异步版本(`RawStore`)。 */
export type RawOps = {
  mkdtemp(prefix: string): string;
  init(dir: string, files: ReadonlyArray<readonly [string, string]>): void;
  read(rel: string): string | null;
  tree(rel: string): Record<string, string> | null;
  list(rel: string): string[];
  write(rel: string, body: string, unlocked: boolean): void;
  remove(rel: string, unlocked: boolean): void;
  snapshot(rel: string): Record<string, string>;
  rmtree(rel: string): void;
};
export const RAW_OPS: readonly (keyof RawOps)[];
export function rawStoreOps(root: string): RawOps;
export function dispatchRaw(ops: RawOps, req: unknown): unknown;
