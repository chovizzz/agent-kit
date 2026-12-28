/**
 * Worker 打包闭包的冻结清单(§20.15 第 8 条):依赖闸(`deps.test.ts`)与打包产物收集器的用例
 * (`test/kw-setup/worker-bundle.test.ts`)共用。新增传递依赖须在这里显式改动并经评审。
 * 6b3-5 增:`worker/fetch-send.ts`(生产发送端)、`src/util/worker-bindings.ts`(与 setup 共用的绑定名)。
 */
export const WORKER_CLOSURE: readonly string[] = Object.freeze([
  'src/mcp/boundary.ts',
  'src/mcp/ids.ts',
  'src/mcp/limits.ts',
  'src/mcp/server.ts',
  'src/mcp/tools.ts',
  'src/object/port.ts',
  'src/object/release-source.ts',
  'src/object/s3.ts',
  'src/object/sigv4.ts',
  'src/ports/errors.ts',
  'src/publish/checks.ts',
  'src/publish/layout.ts',
  'src/publish/order.ts',
  'src/publish/release-json.ts',
  'src/remote/resolve.ts',
  'src/remote/source-reader.ts',
  'src/util/endpoint.ts',
  'src/util/facts-shape.ts',
  'src/util/hash.ts',
  'src/util/versions.ts',
  'src/util/worker-bindings.ts',
  'worker/auth.ts',
  'worker/fetch-send.ts',
  'worker/index.ts',
  'worker/log.ts',
  'worker/rpc.ts',
]);
