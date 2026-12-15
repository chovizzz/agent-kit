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
import { readText } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import {
  buildRealPack,
  ensureTscOut,
  repackReal,
  type EditableFile,
  type RealPack,
} from './real-pack-helper.js';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-release-tgz.mjs');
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

function gate(tgzPath: string, tag: string, extra: string[] = []): Gate {
  const r = spawnSync(process.execPath, [SCRIPT, tgzPath, '--tag', tag, ...extra], {
    cwd: REPO_ROOT,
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
  const pkg = repackReal(real, edit);
  const p = path.join(real.sb.dir, `edited-${++n}.tgz`);
  await safe.writeFile(real.sb.wctx, p, pkg.tgz);
  return gate(p, tag);
}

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
// ---------------------------------------------------------------------------
const SENTINEL_G = /@@RSI_AUTO_PHASE=[^@\r\n]{0,32}@@/g;
const isDistJs = (p: string): boolean => /^dist\/.+\.(?:js|mjs|cjs)$/.test(p);
const lit = (v: string): string => `@@RSI_AUTO_PHASE=${v}@@`;

/** 把 dist 里所有 js 的哨兵换成 `replacement`(空串 = 抹掉),返回换掉了几处 */
function rewriteSentinels(f: EditableFile[], replacement: (i: number) => string): number {
  let n = 0;
  for (const x of f) {
    if (!isDistJs(x.path)) continue;
    const t = x.bytes.toString('utf8');
    const u = t.replace(SENTINEL_G, () => replacement(n++));
    if (u !== t) x.bytes = Buffer.from(u, 'utf8');
  }
  return n;
}
/** 合成「相位 ≥ 2」的假产物:抹掉所有真哨兵,cli.js 换成带哨兵的桩;`runtime` 决定 `rsi auto status --json` 的行为 */
function synth(f: EditableFile[], sentinel: string, runtime: string): void {
  rewriteSentinels(f, () => 'cleared');
  const body =
    runtime === 'garbage'
      ? "console.log('not json');"
      : runtime === 'fail'
        ? 'process.exit(3);'
        : `console.log(JSON.stringify({ phase: ${runtime === 'ok' ? sentinel : runtime} }));`;
  setBin(f, (b) => {
    b.bytes = Buffer.from(
      `#!/usr/bin/env node\nconst S = ${JSON.stringify(lit(sentinel))};\n` +
        `if (process.argv[2] === 'rsi') { ${body} process.exit(0); }\nconsole.log(${JSON.stringify(real.version)});\n`,
    );
  });
}

describe('M13-8 发布前门禁:相位哨兵 G5(真实产物)', () => {
  it('好包:dist 里恰一个哨兵,值 = 源码常量,门禁通过,成功行带 sha256', () => {
    expect(extractPhaseSentinels(real.listing.files)).toEqual([String(RSI_AUTO_PHASE)]);
    const g = gate(real.tgzPath, `v${real.version}`);
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
    expect(g.out).toContain(`sha256=${sha256Hex(real.tgz)}`);
  });

  it('M13-8 相位 = 1(哨兵改 1)→ 只触发 REL_PHASE_V1A', async () => {
    const g = await gateEdited((f) => void rewriteSentinels(f, () => lit('1')));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_V1A']);
  });

  it('M13-8 读不到哨兵(抹掉)→ 只触发 REL_PHASE_UNREADABLE', async () => {
    const g = await gateEdited((f) => void rewriteSentinels(f, () => 'cleared'));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_UNREADABLE']);
  });

  it('M13-8 多个哨兵(另一 chunk 再塞一个同值)→ 只触发 REL_PHASE_MULTI', async () => {
    const g = await gateEdited((f) => {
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
      const g = await gateEdited((f) => void rewriteSentinels(f, () => lit(v)));
      expect(g.code, v).toBe(1);
      expect(codes(g), v).toEqual(['REL_PHASE_INVALID']);
    }
  });

  it('M13-8 .map / .d.ts / 非 dist 路径里的同形文本不计(不会让好包变成 MULTI)', async () => {
    const g = await gateEdited((f) => {
      for (const p of ['dist/main.js.map', 'dist/types.d.ts', 'README.extra.md']) {
        f.push({ path: p, bytes: Buffer.from(`${lit('7')}\n`), mode: 0o644 });
      }
    });
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('M13-8 合成相位 2:运行期读数一致 → 通过', async () => {
    const g = await gateEdited((f) => synth(f, '2', 'ok'));
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });

  it('M13-8 合成相位 2:运行期读数 3 → 只触发 REL_PHASE_MISMATCH', async () => {
    const g = await gateEdited((f) => synth(f, '2', '3'));
    expect(g.code).toBe(1);
    expect(codes(g)).toEqual(['REL_PHASE_MISMATCH']);
  });

  it('M13-8 合成相位 2:运行期输出不是 JSON / 非零退出 / 缺 phase → 只触发 REL_PHASE_UNREADABLE', async () => {
    for (const rt of ['garbage', 'fail', '"x"']) {
      const g = await gateEdited((f) => synth(f, '2', rt));
      expect(g.code, rt).toBe(1);
      expect(codes(g), rt).toEqual(['REL_PHASE_UNREADABLE']);
    }
  });

  it('M13-8 合成相位 0 + 运行期读数 5:V0 不读运行期(显式例外),通过', async () => {
    const g = await gateEdited((f) => synth(f, '0', '5'));
    expect(g.err).toBe('');
    expect(g.code).toBe(0);
  });
});

describe('M13-8 发布前门禁:摘要绑定 G6(--sha256)', () => {
  it('摘要一致 → 通过;改包后沿用旧摘要 → 只触发 REL_DIGEST_MISMATCH(检查对象与登记摘要必须是同一个文件)', async () => {
    const want = sha256Hex(real.tgz);
    const ok = gate(real.tgzPath, `v${real.version}`, ['--sha256', want]);
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    const pkg = repackReal(real, () => undefined);
    const p = path.join(real.sb.dir, 'swapped.tgz');
    await safe.writeFile(real.sb.wctx, p, pkg.tgz);
    expect(sha256Hex(pkg.tgz)).not.toBe(want);
    const bad = gate(p, `v${real.version}`, ['--sha256', want]);
    expect(bad.code).toBe(1);
    expect(codes(bad)).toEqual(['REL_DIGEST_MISMATCH']);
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
