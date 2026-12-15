/**
 * D-AU3 发布前门禁脚本 scripts/check-release-tgz.mjs(docs/contracts.md §19.9.1):对**真实 npm pack 产物**,
 * 好包通过;每一类坏包被拒且只触发对应的稳定码。release.yml 在 `npm publish` 之前对实际待发布的 tgz 调用它。
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { extractPhaseSentinels } from '../../scripts/lib/phase-gate.mjs';
import { sha256Hex } from '../../scripts/lib/tgz-digest.mjs';
import { RSI_AUTO_PHASE } from '../../src/contracts/rsi.js';
import { readText, stat } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { rawSymlink } from '../helpers/raw-links.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import {
  buildRealPack,
  ensureTscOut,
  repackReal,
  type EditableFile,
  type RealPack,
} from './real-pack-helper.js';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-release-tgz.mjs');
/** 源码里的相位常量,声明为 number(不让 TS 按字面量类型 0 把「与 1 比较」判成不可能) */
const SOURCE_PHASE: number = RSI_AUTO_PHASE;
const SAFE_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;

let real: RealPack;

beforeAll(async () => {
  real = await buildRealPack('reltgz-');
  ensureTscOut(real.sb);
}, 300_000);

interface Gate {
  code: number | null;
  out: string;
  err: string;
}

function gate(tgzPath: string, tag: string, extra: string[] = [], cwd: string = REPO_ROOT): Gate {
  const r = spawnSync(process.execPath, [SCRIPT, tgzPath, '--tag', tag, ...extra], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: { PATH: SAFE_PATH, HOME: real.sb.home, KIT_TMP: real.sb.dir },
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

let n = 0;
async function gateEdited(
  edit: (f: EditableFile[]) => void,
  tag = `v${real.version}`,
): Promise<Gate> {
  // G1–G4 用例与相位无关:包内哨兵与(假)构建期相位都固定为 0,与仓库当前的相位常量脱钩(0→1 的 PR 不会让它们变红);
  // 相位本身由下面的 G5 用例与「真实产物」用例覆盖。
  const pkg = repackReal(real, (f) => {
    withSentinel('0')(f);
    edit(f);
  });
  const p = path.join(real.sb.dir, `edited-${++n}.tgz`);
  await safe.writeFile(real.sb.wctx, p, pkg.tgz);
  return gate(p, tag, [], await fakeBuildRoot(0));
}

const exists = async (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );
const codes = (g: Gate): string[] =>
  [...g.err.matchAll(/^(REL_[A-Z0-9_]+):/gm)].map((m) => m[1] as string);
const setBin = (f: EditableFile[], fn: (b: EditableFile) => void): void => {
  const b = f.find((x) => x.path === 'dist/cli.js');
  expect(b).toBeDefined();
  if (b !== undefined) fn(b);
};

describe('发布前门禁 check-release-tgz.mjs(真实 npm pack 产物)', () => {
  it('好包:真实产物(bin 0755、checkPackage / staticSmoke 通过、--version 等于 tag)→ 退出 0', () => {
    const g = gate(real.tgzPath, `v${real.version}`);
    if (SOURCE_PHASE === 1) {
      // 相位 1 的真实产物按设计被 G5 拒绝(W0-13);此时好包形态由下面的重打包对照(哨兵固定 0)承担
      expect(codes(g)).toEqual(['REL_PHASE_V1A']);
      expect(g.code).toBe(1);
      return;
    }
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
    expect(g.out).toContain('通过');
  });

  it('好包对照:同一内容重打包、bin 仍是 0755 → 通过(证明下面的拒绝来自被改的那一处)', async () => {
    const g = await gateEdited(() => undefined);
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('坏包:tar header 里 bin 是 0644(0.3.0–0.3.3 的形态)→ REL_BIN_MODE,只此一项', async () => {
    const g = await gateEdited((f) => setBin(f, (b) => (b.mode = 0o644)));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_BIN_MODE']);
  });

  it('坏包:bin 带特殊位(04755 / 02755)也不合格 → REL_BIN_MODE', async () => {
    for (const mode of [0o4755, 0o2755]) {
      const g = await gateEdited((f) => setBin(f, (b) => (b.mode = mode)));
      expect(g.code, mode.toString(8)).toBe(1);
      expect(codes(g), mode.toString(8)).toEqual(['REL_BIN_MODE']);
    }
  });

  it('坏包:tag 与包内版本不一致 → REL_PACKAGE(checkPackage 拒绝)', async () => {
    const g = await gateEdited(() => undefined, 'v9.9.9');
    expect(g.code).toBe(1);
    expect(codes(g)).toContain('REL_PACKAGE');
  });

  it('坏包:bin 首两字节不是 #!(integrity 已重算)→ REL_SMOKE', async () => {
    const g = await gateEdited((f) =>
      setBin(f, (b) => (b.bytes = Buffer.concat([Buffer.from('//'), b.bytes.subarray(2)]))),
    );
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_SMOKE']);
  });

  it('坏包:解包后 --version 输出不等于 tag 版本(integrity 已重算)→ REL_VERSION_RUN,只此一项', async () => {
    const g = await gateEdited((f) =>
      setBin(f, (b) => (b.bytes = Buffer.from("#!/usr/bin/env node\nconsole.log('9.9.9');\n"))),
    );
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_VERSION_RUN']);
  });

  it('用法错:缺 --tag / tag 形态不对 → 退出 2', () => {
    expect(gate(real.tgzPath, 'latest').code).toBe(2);
    const r = spawnSync(process.execPath, [SCRIPT, real.tgzPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { PATH: SAFE_PATH },
    });
    expect(r.status).toBe(2);
  });

  it('接线:release.yml 先 pack、再跑门禁脚本、最后 npm publish 的恰是同一个 tgz,且都晚于冻结步骤', async () => {
    const y = await readText(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'));
    const freeze = y.indexOf('- name: Release freeze must be lifted');
    const packStep = y.indexOf('- name: Pack and gate the release tarball');
    const publish = y.indexOf('- name: Publish to npm');
    expect(freeze).toBeGreaterThan(0);
    expect(packStep).toBeGreaterThan(freeze);
    expect(publish).toBeGreaterThan(packStep);
    const step = y.slice(packStep, publish);
    expect(step).toContain('npm pack --ignore-scripts');
    expect(step).toContain('node scripts/check-release-tgz.mjs "$TGZ" --tag "${GITHUB_REF_NAME}"');
    expect(step).toContain('RELEASE_TGZ=$TGZ');
    const pub = y.slice(publish);
    expect(pub).toContain('npm publish "$RELEASE_TGZ"');
    expect(pub).toContain('--ignore-scripts');
  });
});

// ---------------------------------------------------------------------------
// M13-8 相位闸(G5)与摘要绑定(G6)——W0-44。真实 npm pack 产物 + repackReal 改包。
// 构建期相位(同一检出的 tsc 产物里的 RSI_AUTO_PHASE)用「假构建根」注入:脚本按 cwd 取 tsc 产物,
// 所以这些用例与仓库当前的相位常量无关(0→1 的 PR 不会让它们变红)。唯一例外是第一条「真实产物哨兵 = 源码常量」。
// ---------------------------------------------------------------------------
const SENTINEL_G = /@@RSI_AUTO_PHASE=[^@\r\n]{0,32}@@/g;
const isDistJs = (p: string): boolean => /^dist\/.+\.(?:js|mjs|cjs)$/.test(p);
const lit = (v: string): string => `@@RSI_AUTO_PHASE=${v}@@`;
const PHASE_ORDER_JS = "['V0','V1a','V1b','V1.5','V2','V3','V4','V5','V6a','V6b']";

/** 把 dist 里所有 js 的哨兵换成 `replacement`(空串 = 抹掉),返回换掉了几处 */
function rewriteSentinels(f: EditableFile[], replacement: (i: number) => string): number {
  let count = 0;
  for (const x of f) {
    if (!isDistJs(x.path)) continue;
    const t = x.bytes.toString('utf8');
    const u = t.replace(SENTINEL_G, () => replacement(count++));
    if (u !== t) x.bytes = Buffer.from(u, 'utf8');
  }
  return count;
}
/** 真实产物里的哨兵统一成 `v` */
const withSentinel =
  (v: string) =>
  (f: EditableFile[]): void => {
    expect(rewriteSentinels(f, () => lit(v))).toBe(1);
  };

let fakeN = 0;
/** 假构建根:`node_modules/.cache/agent-kit-tsc/src/{update(链到真实产物), contracts/rsi.js(假相位事实)}` */
async function fakeBuildRoot(phase: number): Promise<string> {
  const root = path.join(real.sb.dir, `fake-build-${++fakeN}`);
  const out = path.join(root, 'node_modules', '.cache', 'agent-kit-tsc', 'src');
  await safe.mkdirp(real.sb.wctx, path.join(out, 'contracts'));
  await rawSymlink(
    path.join(REPO_ROOT, 'node_modules', '.cache', 'agent-kit-tsc', 'src', 'update'),
    path.join(out, 'update'),
  );
  await safe.writeFile(
    real.sb.wctx,
    path.join(out, 'contracts', 'rsi.js'),
    `export const RSI_AUTO_PHASE_ORDER = ${PHASE_ORDER_JS};\nexport const RSI_AUTO_PHASE = ${phase};\n`,
  );
  return root;
}
/** 改包后在「构建期相位 = buildPhase」的假构建根下跑门禁 */
async function gateAt(
  buildPhase: number,
  edit: (f: EditableFile[]) => void,
  extra: string[] = [],
): Promise<Gate> {
  const pkg = repackReal(real, edit);
  const p = path.join(real.sb.dir, `edited-${++n}.tgz`);
  await safe.writeFile(real.sb.wctx, p, pkg.tgz);
  return gate(p, `v${real.version}`, extra, await fakeBuildRoot(buildPhase));
}

type StatusOut = 'garbage' | 'fail' | Record<string, unknown>;
/**
 * 合成「相位 ≥ 2」的假产物:抹掉所有真哨兵,cli.js 换成带哨兵的桩。桩**只**响应逐项相等的 argv
 * `['rsi','auto','status','--json']`(少一项、多一项或合成一项都走 --version 分支,门禁会读不到),输出由 `out` 决定。
 */
function synth(f: EditableFile[], sentinel: string, out: StatusOut, statusMarker?: string): void {
  rewriteSentinels(f, () => 'cleared');
  const body =
    out === 'garbage'
      ? "console.log('not json');"
      : out === 'fail'
        ? 'process.exit(3);'
        : `console.log(${JSON.stringify(JSON.stringify(out))});`;
  const importLine = statusMarker === undefined ? '' : "import { writeFileSync } from 'node:fs';\n";
  const markStmt =
    statusMarker === undefined ? '' : `writeFileSync(${JSON.stringify(statusMarker)}, '1'); `;
  setBin(f, (b) => {
    b.bytes = Buffer.from(
      `#!/usr/bin/env node\n${importLine}const S = ${JSON.stringify(lit(sentinel))};\n` +
        `if (JSON.stringify(process.argv.slice(2)) === ${JSON.stringify(JSON.stringify(['rsi', 'auto', 'status', '--json']))}) { ${markStmt}${body} process.exit(0); }\n` +
        `console.log(${JSON.stringify(real.version)});\n`,
    );
  });
}

describe('M13-8 发布前门禁:相位哨兵 G5(真实产物)', () => {
  it('真实产物:dist 里恰一个哨兵,值 = 源码常量;门禁通过(相位 1 的真实产物按设计被拒),成功行带 sha256', () => {
    expect(extractPhaseSentinels(real.listing.files)).toEqual([String(RSI_AUTO_PHASE)]);
    const g = gate(real.tgzPath, `v${real.version}`);
    if (SOURCE_PHASE === 1) {
      expect(codes(g)).toEqual(['REL_PHASE_V1A']);
      expect(g.code).toBe(1);
    } else {
      expect(g.err).toBe('');
      expect(g.code).toBe(0);
      expect(g.out).toContain(`sha256=${sha256Hex(real.tgz)}`);
    }
  });

  it('M13-8 相位 0 的真实产物 + 构建期 0 → 通过', async () => {
    const g = await gateAt(0, withSentinel('0'));
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('M13-8 相位 = 1(哨兵为 1)→ 只触发 REL_PHASE_V1A(构建期 0 或 1 都一样)', async () => {
    for (const bp of [0, 1]) {
      const g = await gateAt(bp, withSentinel('1'));
      expect(g.code, String(bp)).toBe(1);
      expect(codes(g), String(bp)).toEqual(['REL_PHASE_V1A']);
    }
  });

  it('M13-8 读不到哨兵(抹掉)→ 只触发 REL_PHASE_UNREADABLE', async () => {
    const g = await gateAt(0, (f) => void rewriteSentinels(f, () => 'cleared'));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_UNREADABLE']);
  });

  it('M13-8 多个哨兵(另一 chunk 再塞一个同值)→ 只触发 REL_PHASE_MULTI', async () => {
    const g = await gateAt(0, (f) => {
      withSentinel('0')(f);
      const other = f.find((x) => isDistJs(x.path) && x.path !== 'dist/cli.js');
      expect(other).toBeDefined();
      if (other !== undefined) {
        other.bytes = Buffer.concat([other.bytes, Buffer.from(`\nconst Z = "${lit('0')}";\n`)]);
      }
    });
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_MULTI']);
  });

  it('M13-8 非法值(99 / 01 / -1 / 1.5 / 空)→ 只触发 REL_PHASE_INVALID', async () => {
    for (const v of ['99', '01', '-1', '1.5', '']) {
      const g = await gateAt(0, (f) => void rewriteSentinels(f, () => lit(v)));
      expect(g.code, v).toBe(1);
      expect(codes(g), v).toEqual(['REL_PHASE_INVALID']);
    }
  });

  it('M13-8 哨兵与构建期相位不一致 → 只触发 REL_PHASE_MISMATCH(带 0 哨兵的非 0 构建不能借 V0 例外溜过)', async () => {
    for (const [bp, sv] of [
      [2, '0'],
      [1, '0'],
      [0, '2'],
    ] as const) {
      const g = await gateAt(bp, (f) => synth(f, sv, { auto: { phase: Number(sv) } }));
      expect(g.code, `${bp}/${sv}`).toBe(1);
      expect(codes(g), `${bp}/${sv}`).toEqual(['REL_PHASE_MISMATCH']);
    }
  });

  it('M13-8 .map / .d.ts / 非 dist 路径里的同形文本不计(不会让好包变成 MULTI)', async () => {
    const g = await gateAt(0, (f) => {
      withSentinel('0')(f);
      for (const p of ['dist/main.js.map', 'dist/types.d.ts', 'README.extra.md']) {
        f.push({ path: p, bytes: Buffer.from(`${lit('7')}\n`), mode: 0o644 });
      }
    });
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('M13-8 合成相位 2(构建期 2):真 CLI 形状 {auto:{phase:2}} → 通过', async () => {
    const g = await gateAt(2, (f) => synth(f, '2', { auto: { phase: 2 } }));
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('M13-8 合成相位 2:运行期 auto.phase = 3 → 只触发 REL_PHASE_MISMATCH', async () => {
    const g = await gateAt(2, (f) => synth(f, '2', { auto: { phase: 3 } }));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_MISMATCH']);
  });

  it('M13-8 合成相位 2:不是 JSON / 非零退出 / 缺 auto.phase / phase 非整数 / phase 在顶层 → 只触发 REL_PHASE_UNREADABLE', async () => {
    const cases: [string, StatusOut][] = [
      ['garbage', 'garbage'],
      ['fail', 'fail'],
      ['missing', { auto: {} }],
      ['no auto', {}],
      ['string', { auto: { phase: '2' } }],
      ['float', { auto: { phase: 2.5 } }],
      ['top-level only', { phase: 2 }],
    ];
    for (const [name, out] of cases) {
      const g = await gateAt(2, (f) => synth(f, '2', out));
      expect(g.code, name).toBe(1);
      expect(codes(g), name).toEqual(['REL_PHASE_UNREADABLE']);
    }
  });

  it('M13-8 合成相位 0:V0 不调用运行期取数(显式例外);对照:同一桩在相位 2 下确实会被调用', async () => {
    const marker = path.join(real.sb.home, 'status-ran-marker');
    const g = await gateAt(0, (f) => synth(f, '0', { auto: { phase: 5 } }, marker));
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
    expect(await exists(marker)).toBe(false);
    const g2 = await gateAt(2, (f) => synth(f, '2', { auto: { phase: 2 } }, marker));
    expect(g2.err).toBe('');
    expect(g2.code).toBe(0);
    expect(await exists(marker)).toBe(true);
    await safe.remove(real.sb.wctx, marker);
  });

  it('M13-8 取不到构建期相位事实(tsc 产物里没有 contracts/rsi.js)→ 只触发 REL_PHASE_ORDER_UNKNOWN', async () => {
    const pkg = repackReal(real, withSentinel('0'));
    const p = path.join(real.sb.dir, `edited-${++n}.tgz`);
    await safe.writeFile(real.sb.wctx, p, pkg.tgz);
    const root = await fakeBuildRoot(0);
    await safe.remove(
      real.sb.wctx,
      path.join(root, 'node_modules', '.cache', 'agent-kit-tsc', 'src', 'contracts'),
    );
    const g = gate(p, `v${real.version}`, [], root);
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_ORDER_UNKNOWN']);
  });
});

describe('M13-8 发布前门禁:摘要绑定 G6(--sha256)', () => {
  /** 与仓库当前相位无关的可发布包:哨兵统一成 0,在构建期 0 的假构建根下跑 */
  const publishable = async (edit: (f: EditableFile[]) => void = () => undefined) => {
    const pkg = repackReal(real, (f) => {
      withSentinel('0')(f);
      edit(f);
    });
    const p = path.join(real.sb.dir, `edited-${++n}.tgz`);
    await safe.writeFile(real.sb.wctx, p, pkg.tgz);
    return { p, tgz: pkg.tgz };
  };
  const run = async (p: string, extra: string[]): Promise<Gate> =>
    gate(p, `v${real.version}`, extra, await fakeBuildRoot(0));

  it('摘要一致 → 通过;改包后沿用旧摘要 → 只触发 REL_DIGEST_MISMATCH(检查对象与登记摘要必须是同一个文件)', async () => {
    const a = await publishable();
    const want = sha256Hex(a.tgz);
    const ok = await run(a.p, ['--sha256', want]);
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`sha256=${want}`);
    const b = await publishable((f) => {
      const t = f.find((x) => x.path === 'README.md');
      if (t !== undefined) t.bytes = Buffer.concat([t.bytes, Buffer.from('\nchanged\n')]);
    });
    expect(sha256Hex(b.tgz)).not.toBe(want);
    const bad = await run(b.p, ['--sha256', want]);
    expect(bad.code).toBe(1);
    expect(codes(bad)).toEqual(['REL_DIGEST_MISMATCH']);
  });

  it('摘要不符时立即退出:不解压、不执行包内任何代码(包内 cli.js 会写标记文件,标记必须不存在)', async () => {
    const marker = path.join(real.sb.home, 'cli-ran-marker');
    const a = await publishable((f) =>
      setBin(f, (b) => {
        b.bytes = Buffer.from(
          `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '1');\nconsole.log(${JSON.stringify(real.version)});\n`,
        );
      }),
    );
    // 对照:摘要正确时该桩确实会被执行(证明标记机制有效)
    const good = await run(a.p, ['--sha256', sha256Hex(a.tgz)]);
    expect(await exists(marker), good.err).toBe(true);
    await safe.remove(real.sb.wctx, marker);
    const bad = await run(a.p, ['--sha256', sha256Hex(real.tgz)]);
    expect(codes(bad)).toEqual(['REL_DIGEST_MISMATCH']);
    expect(await exists(marker)).toBe(false);
  });

  it('摘要比对先于解压:非法 gzip 配错摘要只报 REL_DIGEST_MISMATCH;配对摘要才走到解压并报 REL_TGZ_UNREADABLE', async () => {
    const junk = Buffer.from('not-a-gzip-stream');
    const p = path.join(real.sb.dir, `junk-${++n}.tgz`);
    await safe.writeFile(real.sb.wctx, p, junk);
    const wrong = await run(p, ['--sha256', sha256Hex(real.tgz)]);
    expect(wrong.code).toBe(1);
    expect(codes(wrong)).toEqual(['REL_DIGEST_MISMATCH']);
    const right = await run(p, ['--sha256', sha256Hex(junk)]);
    expect(right.code).toBe(1);
    expect(right.err).toContain('REL_TGZ_UNREADABLE');
  });

  it('--sha256 缺值 / 重复 / 格式不对 → 用法错 2(不是被当成没传)', () => {
    const good = sha256Hex(real.tgz);
    expect(gate(real.tgzPath, `v${real.version}`, ['--sha256']).code).toBe(2);
    expect(gate(real.tgzPath, `v${real.version}`, ['--sha256', good, '--sha256', good]).code).toBe(
      2,
    );
    for (const bad of ['', good.toUpperCase(), good.slice(1), `${good}0`, 'zz']) {
      expect(gate(real.tgzPath, `v${real.version}`, ['--sha256', bad]).code, bad).toBe(2);
    }
  });
});
