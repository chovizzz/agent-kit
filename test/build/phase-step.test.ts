/**
 * M13-8 一 PR 一级(W0-44):scripts/lib/phase-step.mjs 纯函数 + scripts/check-phase-step.mjs 真 git 临时仓库。
 * 判据:差值 ∈ {0,+1};+1 时只允许常量行与 test/、docs/ 的改动;基线不可解析 / 浅克隆 / 缺参 = 拒。
 */
import * as path from 'node:path';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  PHASE_FILE,
  STEP_ALLOWED_PREFIXES,
  parsePhaseConstant,
  phaseStepViolations,
} from '../../scripts/lib/phase-step.mjs';
import { RSI_AUTO_PHASE } from '../../src/contracts/rsi.js';
import { runSync } from '../../src/io/exec.js';
import { readText } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, type Sandbox } from './helpers.js';
import { spawnTool } from './real-pack-helper.js';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-phase-step.mjs');
const rsi = (n: number, extra = ''): string =>
  `// head\nexport const RSI_AUTO_PHASE = ${n};\n${extra}export const OTHER = 1;\n`;
const psv = (i: Parameters<typeof phaseStepViolations>[0]): string[] =>
  phaseStepViolations(
    typeof i === 'object' && i !== null ? { baseMode: '100644', headMode: '100644', ...i } : i,
  );
const codesOf = (v: readonly string[]): string[] => v.map((x) => x.split(':')[0] as string);

describe('M13-8 parsePhaseConstant', () => {
  it('恰一行匹配才返回值', () => {
    expect(parsePhaseConstant(rsi(0))).toBe(0);
    expect(parsePhaseConstant(rsi(12))).toBe(12);
  });
  it('0 个 / 2 个声明 / 形态不同(表达式、类型标注、let、未导出、再导出、前导零、十六进制)→ undefined', () => {
    for (const bad of [
      'export const X = 1;\n',
      rsi(0) + rsi(0),
      'export const RSI_AUTO_PHASE = 0 + 1;\n',
      'export const RSI_AUTO_PHASE = 01;\n',
      'export const RSI_AUTO_PHASE = 0x1;\n',
      'export const RSI_AUTO_PHASE = 1 as number;\n',
      'export const RSI_AUTO_PHASE: number = 1;\n',
      'export let RSI_AUTO_PHASE = 1;\n',
      'const RSI_AUTO_PHASE = 1;\nexport { RSI_AUTO_PHASE };\n',
      'const A = 1;\nexport { A as RSI_AUTO_PHASE };\n',
      'export const RSI_AUTO_PHASE = 1, OTHER2 = 2;\n',
      "import { RSI_AUTO_PHASE } from './x.js';\nexport const Y = 1;\n",
      'export function RSI_AUTO_PHASE() {}\n',
      'export const { RSI_AUTO_PHASE } = { RSI_AUTO_PHASE: 1 };\n',
    ]) {
      expect(parsePhaseConstant(bad), bad).toBeUndefined();
    }
    expect(parsePhaseConstant(undefined)).toBeUndefined();
    expect(parsePhaseConstant(5)).toBeUndefined();
  });
  it('注释 / 字符串 / 模板里的同形文本不算声明;真声明带行尾注释仍合法', () => {
    expect(
      parsePhaseConstant('// export const RSI_AUTO_PHASE = 0;\nexport const RSI_AUTO_PHASE = 1;\n'),
    ).toBe(1);
    expect(
      parsePhaseConstant(
        '/* export const RSI_AUTO_PHASE = 0; */\nexport const RSI_AUTO_PHASE = 2;\n',
      ),
    ).toBe(2);
    expect(
      parsePhaseConstant(
        "const s = 'export const RSI_AUTO_PHASE = 0;';\nexport const RSI_AUTO_PHASE = 3;\n",
      ),
    ).toBe(3);
    expect(parsePhaseConstant('export const RSI_AUTO_PHASE = 1; // x\n')).toBe(1);
    // 真声明被改成非字面量、旧值只残留在注释里:不得读成「旧值」
    expect(
      parsePhaseConstant(
        '// export const RSI_AUTO_PHASE = 0;\nexport const RSI_AUTO_PHASE = 1 + 1;\n',
      ),
    ).toBeUndefined();
    expect(
      parsePhaseConstant(
        'const s = `export const RSI_AUTO_PHASE = 0;`;\nexport const RSI_AUTO_PHASE = 0 + 0;\n',
      ),
    ).toBeUndefined();
  });
});

describe('M13-8 phaseStepViolations:例表', () => {
  const same = { baseText: rsi(0), headText: rsi(0) };
  it('差值 0:任意改动都不受 +1 白名单约束', () => {
    expect(psv({ ...same, changed: ['src/x.ts', 'scripts/a.mjs'] })).toEqual([]);
  });
  it('差值 +1,只改常量行 + test/docs → 通过', () => {
    const v = psv({
      baseText: rsi(0),
      headText: rsi(1),
      changed: [PHASE_FILE, 'test/a.test.ts', 'docs/contracts.md'],
    });
    expect(v).toEqual([]);
  });
  it('差值 +2 / -1 / 0→9 → PHASE_STEP_LEVEL', () => {
    for (const [a, b] of [
      [0, 2],
      [1, 0],
      [2, 1],
      [0, 9],
    ] as const) {
      const v = psv({ baseText: rsi(a), headText: rsi(b), changed: [PHASE_FILE] });
      expect(codesOf(v), `${a}->${b}`).toEqual(['PHASE_STEP_LEVEL']);
    }
  });
  it('+1 夹带 src 其它文件 / scripts / .github / package.json / 锁文件 / packages → PHASE_STEP_SCOPE', () => {
    for (const p of [
      'src/contracts/rsi-phase-caps.ts',
      'src/rsi/x.ts',
      'scripts/lib/phase-gate.mjs',
      '.github/workflows/release.yml',
      'package.json',
      'pnpm-lock.yaml',
      'packages/kw/src/a.ts',
      'vitest.config.ts',
      'test/../src/x.ts',
      'testx/a.ts',
    ]) {
      const v = psv({
        baseText: rsi(0),
        headText: rsi(1),
        changed: [PHASE_FILE, p],
      });
      expect(codesOf(v), p).toEqual(['PHASE_STEP_SCOPE']);
    }
  });
  it('+1 时常量文件除常量行外还有别的改动(相位表 / REQUIRES 等同文件)→ PHASE_STEP_SCOPE', () => {
    const v = psv({
      baseText: rsi(0),
      headText: rsi(1, 'export const SNEAK = 1;\n'),
      changed: [PHASE_FILE],
    });
    expect(codesOf(v)).toEqual(['PHASE_STEP_SCOPE']);
  });
  it('基线 / 头部不可解析 / 缺参 / 类型错 → PHASE_STEP_UNPARSEABLE,不抛', () => {
    const bad = [
      undefined,
      {},
      { baseText: rsi(0), headText: rsi(0) },
      { baseText: rsi(0), headText: rsi(0), changed: 'x' },
      { baseText: 'nothing', headText: rsi(1), changed: [PHASE_FILE] },
      { baseText: rsi(0), headText: 'nothing', changed: [PHASE_FILE] },
      { baseText: rsi(0), headText: rsi(1), changed: [PHASE_FILE, 5] },
    ];
    for (const b of bad) {
      const v = psv(b as never);
      expect(codesOf(v), JSON.stringify(b)).toEqual(['PHASE_STEP_UNPARSEABLE']);
    }
  });
  it('M13-8 文本有语法诊断(孤立 `)`,TS 仍会恢复出常量声明)→ PHASE_STEP_UNPARSEABLE:基线损坏 / 头部损坏 / 两端损坏各一例;对照两端干净 → 通过', () => {
    const broken = (n: number): string => `${rsi(n)})\n`;
    expect(parsePhaseConstant(broken(0))).toBeUndefined();
    expect(parsePhaseConstant(rsi(0))).toBe(0);
    const cases: [string, string, string][] = [
      ['基线损坏', broken(0), rsi(0)],
      ['头部损坏', rsi(0), broken(0)],
      ['两端损坏', broken(0), broken(0)],
      ['基线损坏 + 提相位', broken(0), rsi(1)],
      ['头部损坏 + 提相位', rsi(0), broken(1)],
    ];
    for (const [name, baseText, headText] of cases) {
      const v = psv({ baseText, headText, changed: [PHASE_FILE] });
      expect(codesOf(v), name).toEqual(['PHASE_STEP_UNPARSEABLE']);
    }
    expect(psv({ baseText: rsi(0), headText: rsi(0), changed: [PHASE_FILE] })).toEqual([]);
  });
  it('M13-8 真实 src/contracts/rsi.ts 零语法诊断(否则全仓 Phase step 恒红),且解析值 = 导出常量', async () => {
    const text = await readText(path.join(REPO_ROOT, PHASE_FILE));
    expect(parsePhaseConstant(text)).toBe(RSI_AUTO_PHASE);
    expect(psv({ baseText: text, headText: text, changed: [PHASE_FILE] })).toEqual([]);
  });
  it('M13-8 +1 时常量文件的 git mode 变化 / 非普通文件 / 缺失 → PHASE_STEP_SCOPE', () => {
    const mk = (baseMode?: string, headMode?: string) =>
      phaseStepViolations({
        baseText: rsi(0),
        headText: rsi(1),
        changed: [PHASE_FILE],
        baseMode,
        headMode,
      });
    expect(mk('100644', '100644')).toEqual([]);
    expect(mk('100755', '100755')).toEqual([]);
    for (const [a, b] of [
      ['100644', '100755'],
      ['100644', '120000'],
      ['120000', '120000'],
      [undefined, '100644'],
      ['100644', undefined],
      ['100644', ''],
    ] as const) {
      expect(codesOf(mk(a, b)), `${a}/${b}`).toEqual(['PHASE_STEP_SCOPE']);
    }
  });
  it('M13-8 差值 0 时任一端不是普通文件(符号链接 120000 / 子模块 160000 / 缺失)也拒 PHASE_STEP_SCOPE', () => {
    const mk = (baseMode?: string, headMode?: string) =>
      phaseStepViolations({
        baseText: rsi(0),
        headText: rsi(0),
        changed: [],
        baseMode,
        headMode,
      });
    expect(mk('100644', '100644')).toEqual([]);
    expect(mk('100644', '100755')).toEqual([]);
    for (const [a, b] of [
      ['100644', '120000'],
      ['120000', '100644'],
      ['160000', '100644'],
      ['100644', '160000'],
      [undefined, '100644'],
      ['100644', undefined],
    ] as const) {
      expect(codesOf(mk(a, b)), `${a}/${b}`).toEqual(['PHASE_STEP_SCOPE']);
    }
  });
  it('M13-8 路径诊断单行:含换行 / 回车 / U+2028 / U+2029 / 制表符的路径被转义(U+2028 / U+2029 显式转成反斜杠序列),违规恰一行', () => {
    // [原始路径, 诊断里应出现的引号内文本(写成字面反斜杠序列,不用 JSON.stringify 当预言机)]
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['src/a\nPHASE_STEP_FAKE: x.ts', 'src/a\\nPHASE_STEP_FAKE: x.ts'],
      ['src/a\rb.ts', 'src/a\\rb.ts'],
      ['src/a\u2028b.ts', 'src/a\\u2028b.ts'],
      ['src/a\u2029b.ts', 'src/a\\u2029b.ts'],
      ['src/a\tb.ts', 'src/a\\tb.ts'],
    ];
    for (const [evil, shown] of cases) {
      const v = psv({ baseText: rsi(0), headText: rsi(1), changed: [evil] });
      expect(v.length, JSON.stringify(evil)).toBe(1);
      expect(v[0]).not.toMatch(/[\n\r\u2028\u2029\t]/);
      expect(v[0]).toContain(`"${shown}"`);
    }
  });
  it('M13-8 注释里藏旧值、真声明改成非字面量 → PHASE_STEP_UNPARSEABLE(不得按「差值 0」放行)', () => {
    const v = psv({
      baseText: rsi(0),
      headText: '// export const RSI_AUTO_PHASE = 0;\nexport const RSI_AUTO_PHASE = 1 + 1;\n',
      changed: [PHASE_FILE],
    });
    expect(codesOf(v)).toEqual(['PHASE_STEP_UNPARSEABLE']);
  });
  it('允许前缀表只含 test/ 与 docs/(防白名单被悄悄放宽)', () => {
    expect([...STEP_ALLOWED_PREFIXES].sort()).toEqual(['docs/', 'test/']);
  });
});

describe('M13-8 phaseStepViolations:属性', () => {
  const pathArb = fc.oneof(
    fc.constantFrom(
      'src/a.ts',
      'scripts/a.mjs',
      '.github/a.yml',
      'package.json',
      'README.md',
      'test/a.ts',
      'docs/a.md',
    ),
    fc.string({ maxLength: 12 }),
  );
  const allowed = (p: string): boolean =>
    !p.split('/').includes('..') &&
    (p === PHASE_FILE || STEP_ALLOWED_PREFIXES.some((x) => p.startsWith(x)));

  it('通过当且仅当 差值∈{0,1} 且(+1 时每个路径都被允许、常量文件只差常量行)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        fc.array(pathArb, { maxLength: 4 }),
        fc.boolean(),
        (a, b, changed, sneak) => {
          const v = psv({
            baseText: rsi(a),
            headText: rsi(b, sneak ? 'export const SNEAK = 1;\n' : ''),
            changed,
          });
          const diff = b - a;
          let expected: boolean;
          if (diff === 0) expected = true;
          else if (diff !== 1) expected = false;
          else {
            const pathsOk = changed.every(allowed);
            const fileOk = !changed.includes(PHASE_FILE) || !sneak;
            // 头部文件内容已变(sneak)而路径列表里没列它,同样不得放行:以文本为准
            expected = pathsOk && !sneak && fileOk;
          }
          expect(v.length === 0).toBe(expected);
        },
      ),
      { numRuns: 400 },
    );
  });
  it('任意垃圾入参不抛且拒', () => {
    fc.assert(
      fc.property(fc.anything(), (x) => {
        expect(psv(x as never).length).toBeGreaterThan(0);
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// 真 git 临时仓库
// ---------------------------------------------------------------------------
let sb: Sandbox;
beforeAll(async () => {
  sb = await makeSandbox('phase-step-');
});
let seq = 0;
async function freshDir(label: string): Promise<string> {
  const d = path.join(sb.dir, `${label}-${++seq}`);
  await safe.mkdirp(sb.wctx, d);
  return d;
}
const gitEnv = (): Record<string, string> => ({
  HOME: sb.home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'ci',
  GIT_AUTHOR_EMAIL: 'ci',
  GIT_COMMITTER_NAME: 'ci',
  GIT_COMMITTER_EMAIL: 'ci',
});
function git(cwd: string, ...args: string[]): string {
  const r = runSync(sb.wctx, 'git', args, { cwd, env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
async function put(root: string, rel: string, text: string | Uint8Array): Promise<void> {
  const abs = path.join(root, rel);
  await safe.mkdirp(sb.wctx, path.dirname(abs));
  await safe.writeFile(sb.wctx, abs, text);
}
async function mkRepo(): Promise<string> {
  const dir = await freshDir('repo');
  git(dir, 'init', '-q', '-b', 'main');
  await put(dir, PHASE_FILE, rsi(0));
  await put(dir, 'src/other.ts', 'export const A = 1;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}
function runStep(
  cwd: string,
  args: string[] = [],
): { code: number | null; out: string; err: string } {
  const r = spawnTool(process.execPath, [SCRIPT, ...args], cwd, gitEnv());
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function commitAll(dir: string, msg: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
}

describe('M13-8 check-phase-step.mjs(真 git 仓库)', () => {
  it('HEAD 与 origin/main 相同 → 差值 0,通过', async () => {
    const dir = await mkRepo();
    const r = runStep(dir);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });
  it('只翻常量行 + test/ + docs/ → 通过', async () => {
    const dir = await mkRepo();
    await put(dir, PHASE_FILE, rsi(1));
    await put(dir, 'test/x.test.ts', 'x\n');
    await put(dir, 'docs/y.md', 'y\n');
    commitAll(dir, 'step');
    const r = runStep(dir);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });
  it('0→2 → 拒 PHASE_STEP_LEVEL', async () => {
    const dir = await mkRepo();
    await put(dir, PHASE_FILE, rsi(2));
    commitAll(dir, 'jump');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_LEVEL');
  });
  it('+1 夹带 src 其它文件 / 重命名出 src → 拒 PHASE_STEP_SCOPE', async () => {
    const dir = await mkRepo();
    await put(dir, PHASE_FILE, rsi(1));
    await put(dir, 'src/other.ts', 'export const A = 2;\n');
    commitAll(dir, 'sneak');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
  });
  it('+1 时把 src 文件重命名到 test/:源路径仍计入 → 拒', async () => {
    const dir = await mkRepo();
    await put(dir, PHASE_FILE, rsi(1));
    await safe.mkdirp(sb.wctx, path.join(dir, 'test'));
    git(dir, 'mv', 'src/other.ts', 'test/other.ts');
    commitAll(dir, 'rename');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
  });
  it('相位文本可解析、差值 0、HEAD 条目是符号链接 → 拒 PHASE_STEP_SCOPE(真 Git 树)', async () => {
    const dir = await mkRepo();
    // 链接目标文本本身就是合法的相位声明:git show 读到的是链接目标文本,不是目标文件内容。
    // 先把该文本作为普通文件入库取得 blob,再把索引条目改写成 120000(符号链接)。
    await put(dir, PHASE_FILE, 'export const RSI_AUTO_PHASE = 0;');
    git(dir, 'add', PHASE_FILE);
    const blob = git(dir, 'rev-parse', `:${PHASE_FILE}`);
    git(dir, 'update-index', '--cacheinfo', `120000,${blob},${PHASE_FILE}`);
    git(dir, 'commit', '-q', '-m', 'phase file becomes a symlink');
    expect(git(dir, 'ls-tree', 'HEAD', '--', PHASE_FILE)).toMatch(/^120000 /);
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
    expect(r.err).not.toContain('PHASE_STEP_GIT_FAILED');
  });
  it('HEAD 条目是符号链接且其 blob 是非法 UTF-8 → 仍报 PHASE_STEP_SCOPE,不是 GIT_FAILED(锁住「先看 mode、不读 blob」)', async () => {
    const dir = await mkRepo();
    // blob 是 0xff 0xfe 开头的非法 UTF-8:若实现先读 blob 再按 mode 拒,严格解码会先抛 → GIT_FAILED
    await put(
      dir,
      PHASE_FILE,
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('\nexport const RSI_AUTO_PHASE = 0;\n'),
      ]),
    );
    git(dir, 'add', PHASE_FILE);
    const blob = git(dir, 'rev-parse', `:${PHASE_FILE}`);
    git(dir, 'update-index', '--cacheinfo', `120000,${blob},${PHASE_FILE}`);
    git(dir, 'commit', '-q', '-m', 'phase file becomes a symlink with a non-utf8 target');
    expect(git(dir, 'ls-tree', 'HEAD', '--', PHASE_FILE)).toMatch(/^120000 /);
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
    expect(r.err).not.toContain('PHASE_STEP_GIT_FAILED');
  });
  describe('子模块忽略配置不得让既有 gitlink 的更新从路径清单里消失(--ignore-submodules=none)', () => {
    const SUB = 'vendor/sub';
    const SHA_A = '1234567890abcdef1234567890abcdef12345678';
    const SHA_B = 'abcdef1234567890abcdef1234567890abcdef12';
    // 基线提交里就有 .gitmodules(ignore = all)与既有 gitlink;待检提交只改 gitlink 的 sha(+ 常量),不碰 .gitmodules
    async function mkSubRepo(): Promise<string> {
      const dir = await mkRepo();
      await put(
        dir,
        '.gitmodules',
        `[submodule "${SUB}"]\n\tpath = ${SUB}\n\turl = https://example.invalid/sub.git\n\tignore = all\n`,
      );
      git(dir, 'add', '.gitmodules');
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${SHA_A},${SUB}`);
      git(dir, 'commit', '-q', '-m', 'base with submodule');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      return dir;
    }
    it('路径白名单外的既有 gitlink 更新 + 提相位 → 拒 PHASE_STEP_SCOPE,诊断点名该路径', async () => {
      const dir = await mkSubRepo();
      await put(dir, PHASE_FILE, rsi(1));
      git(dir, 'add', PHASE_FILE);
      git(dir, 'update-index', '--cacheinfo', `160000,${SHA_B},${SUB}`);
      git(dir, 'commit', '-q', '-m', 'step plus submodule bump');
      const r = runStep(dir);
      expect(r.code).toBe(1);
      expect(r.err).toContain('PHASE_STEP_SCOPE');
      expect(r.err).toContain(SUB);
    });
    it('对照:同一仓库、gitlink 未变、只提相位 → 通过(夹具本身不会引发拒绝)', async () => {
      const dir = await mkSubRepo();
      await put(dir, PHASE_FILE, rsi(1));
      git(dir, 'add', PHASE_FILE);
      git(dir, 'commit', '-q', '-m', 'step only');
      const r = runStep(dir);
      expect(r.err).toBe('');
      expect(r.code).toBe(0);
    });
  });
  it('+1 同时改了常量文件的 git mode(100644 → 100755)→ 拒 PHASE_STEP_SCOPE', async () => {
    const dir = await mkRepo();
    await put(dir, PHASE_FILE, rsi(1));
    git(dir, 'add', PHASE_FILE);
    git(dir, 'update-index', '--chmod=+x', PHASE_FILE);
    git(dir, 'commit', '-q', '-m', 'step with mode change');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
  });
  describe('M13-8 符号链接与非法 UTF-8 普通文件交叉(一端各一):只报 PHASE_STEP_SCOPE,不读 blob,不是 GIT_FAILED / UNPARSEABLE', () => {
    const invalid = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`\n${rsi(0)}`)]);
    async function asSymlink(dir: string): Promise<void> {
      await put(dir, PHASE_FILE, 'export const RSI_AUTO_PHASE = 0;');
      git(dir, 'add', PHASE_FILE);
      const blob = git(dir, 'rev-parse', `:${PHASE_FILE}`);
      git(dir, 'update-index', '--cacheinfo', `120000,${blob},${PHASE_FILE}`);
      git(dir, 'commit', '-q', '-m', 'symlink');
      expect(git(dir, 'ls-tree', 'HEAD', '--', PHASE_FILE)).toMatch(/^120000 /);
    }
    async function asInvalid(dir: string): Promise<void> {
      await put(dir, PHASE_FILE, invalid);
      commitAll(dir, 'invalid utf-8');
      expect(git(dir, 'ls-tree', 'HEAD', '--', PHASE_FILE)).toMatch(/^100644 /);
    }
    for (const [label, linkOnBase] of [
      ['基线是符号链接、待检提交是非法 UTF-8 普通文件', true],
      ['待检提交是符号链接、基线是非法 UTF-8 普通文件(交换两端)', false],
    ] as const) {
      it(label, async () => {
        const dir = await mkRepo();
        await (linkOnBase ? asSymlink(dir) : asInvalid(dir));
        git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        await (linkOnBase ? asInvalid(dir) : asSymlink(dir));
        const r = runStep(dir);
        expect(r.code).toBe(1);
        expect(codesOf(r.err.split('\n').filter((l) => l.startsWith('PHASE_STEP_')))).toEqual([
          'PHASE_STEP_SCOPE',
        ]);
        expect(r.err).not.toContain('PHASE_STEP_GIT_FAILED');
        expect(r.err).not.toContain('PHASE_STEP_UNPARSEABLE');
      });
    }
  });
  describe('M13-8 常量文件有语法错误但 TS 仍能恢复出声明(旧实现放行)→ 拒 PHASE_STEP_UNPARSEABLE', () => {
    for (const [label, baseBroken, headBroken] of [
      ['基线损坏、待检干净、差值 0', true, false],
      ['基线干净、待检损坏、差值 0', false, true],
    ] as const) {
      it(label, async () => {
        const dir = await mkRepo();
        // mkRepo 的基线已含干净的 rsi(0);只有基线要损坏时才有可提交的改动(干净时再提交 = 空提交,git 拒)
        if (baseBroken) {
          await put(dir, PHASE_FILE, `${rsi(0)})\n`);
          commitAll(dir, 'base');
        }
        git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        await put(dir, PHASE_FILE, headBroken ? `${rsi(0)})\n` : rsi(0));
        await put(dir, 'docs/x.md', 'x\n');
        commitAll(dir, 'head');
        const r = runStep(dir);
        expect(r.code).toBe(1);
        expect(r.err).toContain('PHASE_STEP_UNPARSEABLE');
      });
    }
  });
  describe('常量文件含非法 UTF-8 字节(有损解码会让两份「看起来相同」)→ 拒 PHASE_STEP_GIT_FAILED', () => {
    // 非法一端是 0xff 0xfe;合法一端写字面 U+FFFD U+FFFD,使有损解码后除相位值外文本逐字相同
    const bad = (n: number): Buffer =>
      Buffer.concat([Buffer.from('// '), Buffer.from([0xff, 0xfe]), Buffer.from(`\n${rsi(n)}`)]);
    const good = (n: number): string => `// \uFFFD\uFFFD\n${rsi(n)}`;
    for (const [label, baseBad, headBad] of [
      ['两端都非法', true, true],
      ['仅基线非法', true, false],
      ['仅待检提交非法', false, true],
    ] as const) {
      it(label, async () => {
        const dir = await mkRepo();
        await put(dir, PHASE_FILE, baseBad ? bad(0) : good(0));
        commitAll(dir, 'base');
        git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        await put(dir, PHASE_FILE, headBad ? bad(1) : good(1));
        commitAll(dir, 'head');
        const r = runStep(dir);
        expect(r.code).toBe(1);
        expect(r.err).toContain('PHASE_STEP_GIT_FAILED');
      });
    }
  });
  it('待检提交删除了常量文件(条目缺失)→ 拒 PHASE_STEP_SCOPE,不是 GIT_FAILED', async () => {
    const dir = await mkRepo();
    git(dir, 'rm', '-q', PHASE_FILE);
    git(dir, 'commit', '-q', '-m', 'delete phase file');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
    expect(r.err).not.toContain('PHASE_STEP_GIT_FAILED');
  });
  it('待检提交把常量文件换成本仓库没有对象的 gitlink(160000)→ 拒 PHASE_STEP_SCOPE,不是 GIT_FAILED', async () => {
    const dir = await mkRepo();
    git(dir, 'rm', '-q', '--cached', PHASE_FILE);
    git(
      dir,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${'1234567890abcdef1234567890abcdef12345678'},${PHASE_FILE}`,
    );
    git(dir, 'commit', '-q', '-m', 'phase file becomes gitlink');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SCOPE');
    expect(r.err).not.toContain('PHASE_STEP_GIT_FAILED');
  });
  it('基线分支落后(main 前进了别的提交)时以 merge-base 为准:只看本分支的改动', async () => {
    const dir = await mkRepo();
    git(dir, 'checkout', '-q', '-b', 'topic');
    await put(dir, PHASE_FILE, rsi(1));
    commitAll(dir, 'step');
    git(dir, 'checkout', '-q', 'main');
    await put(dir, 'src/other.ts', 'export const A = 3;\n');
    commitAll(dir, 'main moves');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(dir, 'checkout', '-q', 'topic');
    const r = runStep(dir);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });
  it('base 引用不存在 → 拒(不是通过)', async () => {
    const dir = await mkRepo();
    const r = runStep(dir, ['--base', 'origin/nope']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_BASE_UNRESOLVED');
  });
  describe('显式 --base:不可变提交 sha、HEAD 的祖先;CI 无参调用不再出现', () => {
    const ZERO = '0'.repeat(40);
    it('base 是 HEAD 的祖先(基线 sha)→ 比较基点就是它;+1 通过,0→2 拒 LEVEL', async () => {
      const dir = await mkRepo();
      const baseSha = git(dir, 'rev-parse', 'HEAD');
      await put(dir, PHASE_FILE, rsi(1));
      commitAll(dir, 'step');
      const ok = runStep(dir, ['--base', baseSha]);
      expect(ok.err).toBe('');
      expect(ok.code).toBe(0);
      await put(dir, PHASE_FILE, rsi(2));
      commitAll(dir, 'jump');
      const bad = runStep(dir, ['--base', baseSha]);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain('PHASE_STEP_LEVEL');
    });
    it('基线是指向提交的 annotated tag 对象 sha(不是提交本身)→ 拒 PHASE_STEP_BASE_UNRESOLVED', async () => {
      const dir = await mkRepo();
      git(dir, 'tag', '-a', '-m', 'x', 'v-annot', 'HEAD');
      const tagObj = git(dir, 'rev-parse', 'v-annot');
      expect(tagObj).not.toBe(git(dir, 'rev-parse', 'HEAD'));
      const r = runStep(dir, ['--base', tagObj]);
      expect(r.code).toBe(1);
      expect(r.err).toContain('PHASE_STEP_BASE_UNRESOLVED');
    });
    it('基线不是 HEAD 的祖先(main 前进后拿新 tip 当 base)→ 拒 PHASE_STEP_BASE_NOT_ANCESTOR', async () => {
      const dir = await mkRepo();
      git(dir, 'checkout', '-q', '-b', 'topic');
      await put(dir, PHASE_FILE, rsi(1));
      commitAll(dir, 'step');
      git(dir, 'checkout', '-q', 'main');
      await put(dir, 'src/other.ts', 'export const A = 3;\n');
      commitAll(dir, 'main moves');
      const mainTip = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'checkout', '-q', 'topic');
      const r = runStep(dir, ['--base', mainTip]);
      expect(r.code).toBe(1);
      expect(r.err).toContain('PHASE_STEP_BASE_NOT_ANCESTOR');
    });
    it('合并提交形状(PR 检出:第一父 = 基线 tip):base = 第一父 → 只看 PR 自己的改动,通过;夹带越界改动 → 拒', async () => {
      const dir = await mkRepo();
      git(dir, 'checkout', '-q', '-b', 'topic');
      await put(dir, PHASE_FILE, rsi(1));
      commitAll(dir, 'step');
      git(dir, 'checkout', '-q', '-b', 'topic2');
      await put(dir, 'src/sneak.ts', 'export const S = 1;\n');
      commitAll(dir, 'sneak');
      git(dir, 'checkout', '-q', 'main');
      await put(dir, 'src/other.ts', 'export const A = 3;\n');
      commitAll(dir, 'main moves');
      const mainTip = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'checkout', '-q', '-b', 'ref-ok');
      git(dir, 'merge', '-q', '--no-ff', '-m', 'merge ref', 'topic');
      expect(git(dir, 'rev-parse', 'HEAD^1')).toBe(mainTip);
      const ok = runStep(dir, ['--base', mainTip]);
      expect(ok.err).toBe('');
      expect(ok.code).toBe(0);
      git(dir, 'checkout', '-q', '-b', 'ref-bad', mainTip);
      git(dir, 'merge', '-q', '--no-ff', '-m', 'merge ref 2', 'topic2');
      expect(git(dir, 'rev-parse', 'HEAD^1')).toBe(mainTip);
      const bad = runStep(dir, ['--base', mainTip]);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain('PHASE_STEP_SCOPE');
    });
    it('全零 / 空 / 本仓库没有的 sha / 分支名与 HEAD 等可变引用 → 拒(退 1,稳定码 PHASE_STEP_BASE_UNRESOLVED)', async () => {
      const dir = await mkRepo();
      for (const bad of [
        ZERO,
        '',
        'a'.repeat(40),
        'HEAD',
        'origin/main',
        'main',
        'abc1234',
        'A'.repeat(40),
      ]) {
        const r = runStep(dir, ['--base', bad]);
        expect(r.code, JSON.stringify(bad)).toBe(1);
        expect(r.err, JSON.stringify(bad)).toContain('PHASE_STEP_BASE_UNRESOLVED');
      }
    });
  });
  it('base 以 - 开头 / 参数重复 / 未知参数 → 用法错 2', async () => {
    const dir = await mkRepo();
    expect(runStep(dir, ['--base', '--output=x']).code).toBe(2);
    expect(runStep(dir, ['--base', 'a', '--base', 'b']).code).toBe(2);
    expect(runStep(dir, ['--wat']).code).toBe(2);
    expect(runStep(dir, ['--base']).code).toBe(2);
  });
  it('浅克隆 → 拒 PHASE_STEP_SHALLOW', async () => {
    const src = await mkRepo();
    await put(src, 'docs/two.md', 'second commit so that depth 1 really truncates\n');
    commitAll(src, 'second');
    const dir = await freshDir('shallow');
    const r0 = runSync(
      sb.wctx,
      'git',
      ['clone', '-q', '--depth', '1', `file://${src}`, path.join(dir, 'c')],
      { env: gitEnv() },
    );
    expect(r0.status, r0.stderr).toBe(0);
    const r = runStep(path.join(dir, 'c'), ['--base', 'origin/main']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('PHASE_STEP_SHALLOW');
  });
  it('不在 git 仓库里 → 拒', async () => {
    const dir = await freshDir('nogit');
    const r = runStep(dir);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/PHASE_STEP_/);
  });
  it('本仓库当前:HEAD 相对自身 origin/main 的相位常量解析成功且为单一整数', async () => {
    const n = parsePhaseConstant(await readText(path.join(REPO_ROOT, PHASE_FILE)));
    expect(Number.isInteger(n)).toBe(true);
  });
});
