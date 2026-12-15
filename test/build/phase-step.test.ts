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
  it('M13-8 路径诊断单行:含换行 / 回车 / U+2028 / 制表符的路径被 JSON 转义,违规恰一行', () => {
    for (const evil of [
      'src/a\nPHASE_STEP_FAKE: x.ts',
      'src/a\rb.ts',
      'src/a\u2028b.ts',
      'src/a\tb.ts',
    ]) {
      const v = psv({ baseText: rsi(0), headText: rsi(1), changed: [evil] });
      expect(v.length, JSON.stringify(evil)).toBe(1);
      expect(v[0]).not.toMatch(/[\n\r\u2028\t]/);
      expect(v[0]).toContain(JSON.stringify(evil));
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
