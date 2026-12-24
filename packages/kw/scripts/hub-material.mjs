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
import { tagCommitFromLsRemote } from './lib/hub-material.mjs';
import { KW_PACKAGE_NAME } from './lib/pack-gate.mjs';
import { KW_TAG_PREFIX } from './lib/publish-gate.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const registryUrl = ['https:', '', 'registry.npmjs.org', ''].join('/');

/** 查不到 = null;其他失败一律抛(调用方按拒绝处理)。 */
const publishedIntegrity = (/** @type {string} */ version) => {
  try {
    const text = execFileSync(
      'npm',
      ['view', `${KW_PACKAGE_NAME}@${version}`, 'dist.integrity', `--registry=${registryUrl}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
      .toString('utf8')
      .trim();
    return text === '' ? null : text;
  } catch (e) {
    if (/\bE404\b/.test(String(/** @type {{stderr?: unknown}} */ (e).stderr))) return null;
    throw e;
  }
};

/** 以远端的 tag 为准(本地同名 tag 可能是旧的或被改过的);连不上远端 = 抛,按拒绝处理。 */
const tagCommit = (/** @type {string} */ version) => {
  const ref = `refs/tags/${KW_TAG_PREFIX}${version}`;
  const text = execFileSync('git', ['-C', pkgRoot, 'ls-remote', 'origin', ref, `${ref}^{}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
  return tagCommitFromLsRemote(text, version);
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
  registry: { publishedIntegrity, tagCommit },
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
});
