#!/usr/bin/env node
// 生成并核对 skills-hub 的投稿目录(CONTRACT §21.8)。只生成本地材料,不投稿。不进发布包。
// 在仓库检出里运行,输入是从 registry 取回的已发布 tgz:
//   npm pack @chovizzz/kw@<版本>
//   node packages/kw/scripts/hub-material.mjs --tgz <tgz> --version <版本> --out <目录>
// `--check` 只核对 `<目录>` 下已有的材料,不写任何文件。
// namespace 已注册后缺省不生成 PROMOTION.json;首次注册加 `--first-registration`(核对时同样要带)。
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHubMaterial } from './lib/hub-cli.mjs';
import { remoteTagCommit } from './lib/hub-git.mjs';
import { npmViewArgs } from './lib/hub-material.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

/** 查不到 = null;其他失败一律抛(调用方按拒绝处理)。每次查询用一次性空缓存,用完即删。 */
const publishedIntegrity = (/** @type {string} */ version) => {
  const cacheDir = mkdtempSync(join(realpathSync(tmpdir()), 'kw-hub-npm-'));
  try {
    const text = execFileSync('npm', npmViewArgs(version, cacheDir), {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
    return text === '' ? null : text;
  } catch (e) {
    if (/\bE404\b/.test(String(/** @type {{stderr?: unknown}} */ (e).stderr))) return null;
    throw e;
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
};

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
  // 以项目仓库的 tag 为准(本地同名 tag 可能是旧的或被改过的);连不上 = 抛,按拒绝处理
  registry: { publishedIntegrity, tagCommit: (version) => remoteTagCommit(version) },
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
});
