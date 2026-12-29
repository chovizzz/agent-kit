#!/usr/bin/env node
// KW7 7f(CONTRACT §21.13):在干净机器上装好的包里,生产读取口能找到并读全查询 Worker 部署包。
//   node bundle-probe.mjs <已安装的包目录>
// 用的是包自己的 dist/(目录名常量与读取函数),不联网、不要任何凭据。退出码:0 读到;1 没有或不完整。
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2] ?? '';
try {
  const load = (/** @type {string} */ rel) => import(pathToFileURL(join(root, rel)).href);
  const { workerBundleFrom } = await load('dist/cli/setup.js');
  const { WORKER_BUNDLE_DIR } = await load('dist/setup/worker-bundle.js');
  const { NodeFs } = await load('dist/fs/node-fs.js');
  const bundle = await workerBundleFrom(new NodeFs(), join(root, WORKER_BUNDLE_DIR))();
  // MUTATION-ANCHOR: M-DIST-WALK-BUNDLE-PROBE(读不到也算过 -> 包里没带部署包的走通照样通过)
  if (bundle === null) throw new Error('missing');
  process.stdout.write(`bundle-probe: main=${bundle.main} modules=${bundle.modules.length}\n`);
} catch (e) {
  const why = e instanceof Error && /^(missing|worker_bundle_[a-z_]+)$/.test(e.message);
  process.stderr.write(`bundle-probe: ${why ? /** @type {Error} */ (e).message : 'failed'}\n`);
  process.exitCode = 1;
}
