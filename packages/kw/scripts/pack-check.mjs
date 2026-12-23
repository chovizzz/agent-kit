#!/usr/bin/env node
// kw 打包门禁(CONTRACT §21.1 第 2–4 条)。在仓库检出里对 `npm pack` 产出的 tgz 运行:
//   node packages/kw/scripts/pack-check.mjs --tgz <tgz 路径> --sha256 <打包后算出的摘要>
// 期望集合取自本检出的 `git ls-files`(src、examples/synthetic、skill)与 tsconfig.build.json;
// 扫描规则取自同目录的 pack-scan-rules.json,读不到即拒。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPackCheck } from './lib/pack-cli.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
process.exitCode = runPackCheck(process.argv.slice(2), {
  pkgRoot,
  rulesPath: join(pkgRoot, 'scripts', 'pack-scan-rules.json'),
  readFile: (p) => readFileSync(p),
  lsFiles: (dirs) =>
    execFileSync('git', ['-C', pkgRoot, 'ls-files', '-z', '--', ...dirs])
      .toString('utf8')
      .split('\0')
      .filter((f) => f !== ''),
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
});
