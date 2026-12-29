/**
 * KW7 7c 真进程用例:在临时仓库副本(真 git)里跑 kw 的门禁脚本。
 * - M-DIST-FREEZE-INDEPENDENT(§21.3):仓库根有无 `RELEASE_FREEZE`,打包门禁与发布前置的退出码与输出逐字相同;
 * - M-DIST-TAG-ON-MAIN(§21.2 第 3 条 ①):tag 提交不在 origin/main 上 → 发布前置拒绝。
 * 副本只含门禁需要的文件:本包 scripts/(原样复制)、package.json、tsconfig.build.json、tsconfig.worker.json、
 * src/util/versions.ts,外加最小的源文件与 Worker 入口、夹具标记与技能文件;tgz 由测试按白名单构造。git 不读全局与系统配置。
 * 打包门禁要用 typescript:在副本仓库的上一层软链到本仓库装的那份(放在仓库里会被 `git add -A` 收进去)。
 */
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../scripts/lib/pack-gate.mjs';
import { PKG_ROOT } from '../helpers/deps.js';
import { tmpRoot } from '../helpers/real-process.js';
import { makeTgz } from '../helpers/tar-gz.js';
import { runBash } from './run-bash.js';

const VERSION = (
  JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
    version: string;
  }
).version;
const TAG = `kw-v${VERSION}`;

const HARNESS = `
set -eu
cd "$ROOT"
G() { git -c user.name=kw-test -c user.email=kw-test -c commit.gpgsign=false "$@"; }
G -c init.defaultBranch=main init -q .
G add -A
G commit -q -m base
G update-ref refs/remotes/origin/main HEAD
A="$(G rev-parse HEAD)"
run() {
  name="$1"; shift
  "$NODE_BIN" "$@" >"$OUT/$name.out" 2>"$OUT/$name.err" && c=0 || c=$?
  echo "$c" >"$OUT/$name.code"
}
pass() {
  run "pre$1" packages/kw/scripts/check-kw-publish.mjs preflight --tag "$TAG" --commit "$A"
  run "pack$1" packages/kw/scripts/pack-check.mjs --tgz "$TGZ" --sha256 "$SHA"
  run "tgz$1" packages/kw/scripts/check-kw-publish.mjs tgz --tgz "$TGZ" --sha256 "$SHA" --tag "$TAG"
  run "bad$1" packages/kw/scripts/check-kw-publish.mjs preflight --tag kw-v0.1 --commit "$A"
}
pass 0
: > RELEASE_FREEZE
pass 1
rm -f RELEASE_FREEZE
G commit -q --allow-empty -m side
B="$(G rev-parse HEAD)"
run side packages/kw/scripts/check-kw-publish.mjs preflight --tag "$TAG" --commit "$B"
printf '%s\\n%s\\n' "$A" "$B" >"$OUT/commits"
`;

type R = { code: string; out: string; err: string };
let base = '';
let root = '';
let out = '';
const read = (name: string): R => ({
  code: readFileSync(join(out, `${name}.code`), 'utf8').trim(),
  out: readFileSync(join(out, `${name}.out`), 'utf8'),
  err: readFileSync(join(out, `${name}.err`), 'utf8'),
});

beforeAll(async () => {
  base = tmpRoot('kw-freeze-');
  root = join(base, 'repo');
  out = join(base, 'out');
  const pkg = join(root, 'packages', 'kw');
  mkdirSync(out, { recursive: true });
  mkdirSync(join(pkg, 'src', 'util'), { recursive: true });
  mkdirSync(join(pkg, 'examples', 'synthetic'), { recursive: true });
  mkdirSync(join(pkg, 'skill', 'kw'), { recursive: true });
  cpSync(join(PKG_ROOT, 'scripts'), join(pkg, 'scripts'), { recursive: true });
  mkdirSync(join(base, 'node_modules'), { recursive: true });
  symlinkSync(
    dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
    join(base, 'node_modules', 'typescript'),
  );
  mkdirSync(join(pkg, 'worker'), { recursive: true });
  for (const f of [
    'package.json',
    'tsconfig.build.json',
    'tsconfig.worker.json',
    'src/util/versions.ts',
  ])
    cpSync(join(PKG_ROOT, f), join(pkg, f));
  writeFileSync(join(pkg, 'worker', 'index.ts'), 'export const w = 1;\n');
  writeFileSync(join(pkg, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(pkg, 'examples', 'synthetic', '.kw-fixture'), 'synthetic\n');
  writeFileSync(join(pkg, 'skill', 'kw', 'SKILL.md'), '# kw\n');

  const entries: [string, string, number?][] = [
    [
      'package.json',
      JSON.stringify({
        name: '@chovizzz/kw',
        version: VERSION,
        bin: { kw: 'bin/kw.mjs' },
        dependencies: { yaml: '2.9.1' },
        bundleDependencies: ['yaml'],
      }),
    ],
    ['README.md', '# kw\n'],
    ['LICENSE', 'MIT License\n'],
    ['bin/kw.mjs', '#!/usr/bin/env node\n', 0o755],
    ['docs/INSTALL.md', '# install\n'],
    ['docs/SETUP-gateway.md', '# gateway\n'],
    ['docs/SETUP-ssh.md', '# ssh\n'],
    ['docs/SETUP-cloudflare.md', '# cloudflare\n'],
    ['dist-worker/worker/index.js', 'export const w = 1;\n'],
    ['dist/a.js', 'export const a = 1;\n'],
    ['dist/util/versions.js', 'export {};\n'],
    ['examples/synthetic/.kw-fixture', 'synthetic\n'],
    ['skill/kw/SKILL.md', '# kw\n'],
    [
      'node_modules/yaml/package.json',
      JSON.stringify({ name: 'yaml', version: '2.9.1', main: './dist/index.js' }),
    ],
    ['node_modules/yaml/dist/index.js', 'export {};\n'],
  ];
  const tgz = makeTgz(entries.map(([p, data, mode]) => ({ path: `package/${p}`, data, mode })));
  const tgzPath = join(base, 'kw.tgz');
  writeFileSync(tgzPath, tgz);

  const r = await runBash(HARNESS, {
    ROOT: root,
    OUT: out,
    NODE_BIN: process.execPath,
    TAG,
    TGZ: tgzPath,
    SHA: sha256Hex(tgz),
    HOME: base,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  });
  expect(r.err).toBe('');
  expect(r.code).toBe(0);
}, 60_000);

afterAll(() => {
  if (base !== '') rmSync(base, { recursive: true, force: true });
});

describe('M-DIST-FREEZE-INDEPENDENT:根有无 RELEASE_FREEZE,kw 门禁结果逐字相同', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-FREEZE-INDEPENDENT
  it('基线:无冻结文件时三项门禁都通过、文法负例被拒(比对不是空转)', () => {
    expect(read('pre0').code).toBe('0');
    expect(read('pre0').out).toMatch(/^check-kw-publish: preflight PASS /);
    expect(read('pack0')).toMatchObject({ code: '0', err: '' });
    expect(read('pack0').out).toMatch(/^pack-check: PASS /);
    expect(read('tgz0')).toMatchObject({ code: '0', err: '' });
    expect(read('bad0').code).toBe('1');
    expect(read('bad0').err).toContain('tag:shape');
  });
  it.each(['pre', 'pack', 'tgz', 'bad'])('%s:有冻结文件时退出码与输出逐字相同', (name) => {
    expect(read(`${name}1`)).toEqual(read(`${name}0`));
  });
});

describe('M-DIST-TAG-ON-MAIN:真 git 下分支上的提交被拒', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-ON-MAIN
  it('HEAD 是不在 origin/main 上的提交 -> 退出码 1,恰为 tag:not_on_main', () => {
    const r = read('side');
    expect(r.code).toBe('1');
    expect(r.out).toBe('');
    expect(r.err).toBe('check-kw-publish: preflight FAIL\n  tag:not_on_main\n');
  });
});
