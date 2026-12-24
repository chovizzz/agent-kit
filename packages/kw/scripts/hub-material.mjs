#!/usr/bin/env node
// 生成并核对 skills-hub 的投稿目录(CONTRACT §21.8)。只生成本地材料,不投稿。不进发布包。
// 在仓库检出里运行,输入是从 registry 取回的已发布 tgz:
//   npm pack @chovizzz/kw@<版本>
//   node packages/kw/scripts/hub-material.mjs --tgz <tgz> --version <版本> --out <目录>
// `--check` 只核对 `<目录>` 下已有的材料,不写任何文件。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHubMaterial } from './lib/hub-cli.mjs';
import { lsRemoteArgs, npmViewArgs, tagCommitFromLsRemote } from './lib/hub-material.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

/** 查不到 = null;其他失败一律抛(调用方按拒绝处理)。 */
const publishedIntegrity = (/** @type {string} */ version) => {
  try {
    const text = execFileSync('npm', npmViewArgs(version), { stdio: ['ignore', 'pipe', 'pipe'] })
      .toString('utf8')
      .trim();
    return text === '' ? null : text;
  } catch (e) {
    if (/\bE404\b/.test(String(/** @type {{stderr?: unknown}} */ (e).stderr))) return null;
    throw e;
  }
};

/** 以项目仓库的 tag 为准(本地同名 tag 可能是旧的或被改过的);连不上 = 抛,按拒绝处理。 */
const tagCommit = (/** @type {string} */ version) =>
  tagCommitFromLsRemote(
    execFileSync('git', lsRemoteArgs(version), { stdio: ['ignore', 'pipe', 'pipe'] }).toString(
      'utf8',
    ),
    version,
  );

process.exitCode = runHubMaterial(process.argv.slice(2), {
  rulesPath: join(pkgRoot, 'scripts', 'pack-scan-rules.json'),
  readFile: (p) => readFileSync(p),
  listDir: (p) => {
    try {
      return readdirSync(p, { withFileTypes: true }).map((d) => ({
        name: d.name,
        isFile: d.isFile(),
      }));
    } catch (e) {
      if (/** @type {{code?: string}} */ (e).code === 'ENOENT') return null;
      throw e;
    }
  },
  makeDir: (p) => void mkdirSync(p, { recursive: true }),
  writeNewFile: (p, bytes) => writeFileSync(p, bytes, { flag: 'wx', mode: 0o644 }),
  registry: { publishedIntegrity, tagCommit },
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
});
