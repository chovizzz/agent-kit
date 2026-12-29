export declare const CF_SCENE: Readonly<{
  bucket: 'kw-itest-wk';
  authBucket: 'kw-itest-wk-auth';
  worker: 'kw-itest-wk';
  project: 'demo';
}>;
type Target = { account: string; objectOrigin: string };
type Req = { method: string; origin: string; path: string };
export declare function sceneAllowed(at: Target, req: Req): boolean;
export declare function sceneGuard<R extends Req, T>(
  send: (r: R) => Promise<T>,
  at: Target,
): (r: R) => Promise<T>;
export type ScenePorts = {
  deleteWorker(): Promise<number>;
  workerStatus(): Promise<number>;
  listKeys(bucket: string): Promise<readonly string[]>;
  deleteKey(bucket: string, key: string): Promise<number>;
};
export declare function cleanScene(
  ports: ScenePorts,
): Promise<{ keysLeft: number | null; workerPresent: boolean | null; clean: boolean }>;
