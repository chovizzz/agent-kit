import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { errorLine, installCrashGuard } from '../../src/cli/error-line.js';
import type { CrashHost, ErrorRoots } from '../../src/cli/error-line.js';
import { cliEnv, CONFIG, HOME, REPO } from '../helpers/cli-env.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { holds } from '../helpers/prop.js';

/** CONTRACT §19.26-ep:错误行不带绝对路径(真语料运行的 stderr 要过收尾泄漏扫描)。 */
const DATA = `${HOME}/.kw/demo`;

async function built() {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  // 下面几例靠「此时还没有 store」把它注入成坏目录 / 普通文件
  expect(e.mem.exists(`${DATA}/store`)).toBe(false);
  return e;
}

describe('kw 错误出口:真实命令', () => {
  it.each([
    [
      '祖先组/其他可写',
      (m: ReturnType<typeof cliEnv>['mem']) => m.setMode(`${HOME}/.kw`, 0o777),
      '{"path":"<data_dir_ancestor:1>","reason":"ancestor_writable"}',
    ],
    [
      'data_dir 权限过宽',
      (m: ReturnType<typeof cliEnv>['mem']) => m.setMode(DATA, 0o755),
      '{"path":"<data_dir>"}',
    ],
    [
      'data_dir 之下的目录权限过宽',
      (m: ReturnType<typeof cliEnv>['mem']) => m.mkdirp(`${DATA}/store`, 0o755),
      '{"path":"<data_dir>/store"}',
    ],
    [
      '目录位置上是普通文件',
      (m: ReturnType<typeof cliEnv>['mem']) => m.writeFile(`${DATA}/store`, 'x', 0o600),
      '{"path":"<data_dir>/store","reason":"not_dir"}',
    ],
  ])(
    'M-ERRLINE-MAIN:build 遇到 %s -> E_PATH_PERMS,保留 reason,只给相对位置',
    async (_n, breakIt, detail) => {
      const e = await built();
      breakIt(e.mem);
      const r = await e.run(['--config', CONFIG, 'build']);
      expect(r.code).toBe(3);
      expect(r.err).toBe(`error: E_PATH_PERMS ${detail}\n`);
      expect(r.err).not.toContain(HOME);
    },
  );

  it('M-ERRLINE-DOT:kw.yaml 里拿绝对路径当键名 -> unknown_key 保留,路径不出现', async () => {
    const e = await built();
    e.mem.overwrite(CONFIG, `${e.mem.readText(CONFIG)}\n"${HOME}/private": true\n`);
    const r = await e.run(['--config', CONFIG, 'build']);
    expect(r.code).toBe(2);
    expect(r.err).toBe('error: E_CONFIG {"path":".<home>","reason":"unknown_key"}\n');
  });

  it('配置校验期就失败(还不知道 data_dir):退回类别,仍不带目录;上一次运行读到的配置不沿用', async () => {
    const e = await built();
    expect((await e.run(['--config', CONFIG, 'build'])).code).toBe(0);
    e.mem.mkdirp(`${DATA}/.git`);
    const r = await e.run(['--config', CONFIG, 'build']);
    expect(r.code).toBe(3);
    expect(r.err).toBe('error: E_PATH_IN_GIT_TREE {"path":"<home>"}\n');
  });
});

describe('kw --version 带路径参数', () => {
  it.each([[['--version', '/elsewhere/zq']], [['/elsewhere/zq', '--version', '--json']]])(
    '%j -> E_CONFIG,路径不出现在错误行',
    async (argv) => {
      const r = await cliEnv().run(argv);
      expect([r.code, r.out]).toEqual([2, '']);
      expect(r.err).toBe('error: E_CONFIG {"path":"argv","reason":"version_exclusive"}\n');
    },
  );
});

const ROOTS: ErrorRoots = {
  dataDir: '/srv/kw/data',
  storeRoot: '/srv/store',
  sourceRoots: ['/srv/corpus'],
  toolRepoRoot: REPO,
  cwd: `${HOME}/work`,
  homeDir: HOME,
};
const detailOf = (detail: unknown, roots: ErrorRoots = ROOTS): unknown =>
  JSON.parse(errorLine({ code: 'E_X', detail }, roots).slice('error: E_X '.length));

describe('errorLine:归类', () => {
  it.each([
    ['/srv/kw/data', '<data_dir>'],
    ['/srv/kw/data/ledger/usage.jsonl', '<data_dir>/ledger/usage.jsonl'],
    ['/srv/kw/data/../other', '<data_dir>'],
    ['/srv/kw/data-evil/x', '<path>'],
    ['/srv/kw', '<data_dir_ancestor:1>'],
    ['/srv', '<data_dir_ancestor:2>'],
    ['/srv/store/releases/r1', '<storage_root>'],
    ['/srv/corpus/a.md', '<source_root>'],
    [`${REPO}/x`, '<tool_repo>'],
    [`${HOME}/work/kw.yaml`, '<cwd>'],
    [`${HOME}/other`, '<home>'],
    ['~/other', '<home>'],
    ['/elsewhere/x', '<path>'],
    ["open '/elsewhere/a b/c' failed", "open '<path>"],
    ['dir=/elsewhere/x', 'dir=<path>'],
    ['sources[0]./elsewhere/x', 'sources[0].<path>'],
    ['./elsewhere/x', '.<path>'],
    ['a-/elsewhere/x', 'a-<path>'],
    ['a~/elsewhere/x', 'a~<path>'],
    ['打开/elsewhere/x', '打开<path>'],
    ['/srv/kw/data/a and /elsewhere/x', '<data_dir>/a and <path>'],
    ['/srv/kw/data//elsewhere', '<data_dir>/<path>'],
  ])('%s -> %s', (input, want) => {
    expect(detailOf({ path: input })).toEqual({ path: want });
  });

  it('不含绝对路径的值逐字节原样:配置键、相对路径、枚举词、数字、布尔', () => {
    const d = {
      path: 'storage.local.root',
      page: 'pages/a.md',
      file: 'revisions.json',
      reason: 'ancestor_writable',
      field: 'sources[0].root',
      planned_chunks: 3,
      over: false,
    };
    expect(errorLine({ code: 'E_X', detail: d })).toBe(
      'error: E_X {"field":"sources[0].root","file":"revisions.json","over":false,"page":"pages/a.md","path":"storage.local.root","planned_chunks":3,"reason":"ancestor_writable"}\n',
    );
  });

  it('尾部里极多条重复路径也逐条归类,不因递归过深整份丢掉', () => {
    const n = 20_000;
    expect(detailOf({ path: '/srv/kw/data/'.repeat(n) })).toEqual({
      path: `${'<data_dir>/'.repeat(n - 1)}<data_dir>`,
    });
  });

  it('改名后撞在一起的键都留着,没改名的键不被盖掉', () => {
    expect(detailOf({ '<path>': 'keep', '/elsewhere/a': 1, '/elsewhere/b': 2 }, {})).toEqual({
      '<path>': 'keep',
      '<path>#2': 1,
      '<path>#3': 2,
    });
  });

  it('序列化不了的 detail 不抛:只剩错误码', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(errorLine({ code: 'E_X', detail: cyclic })).toContain('<omitted>');
    const hostile = {
      get a(): never {
        throw new Error('/elsewhere/x');
      },
    };
    expect(errorLine({ code: 'E_X', detail: hostile })).toBe('error: E_X {}\n');
  });

  it('M-ERRLINE-SCRUB / M-ERRLINE-KEYS:任意嵌套的值与键名里塞绝对路径,输出都不含它', async () => {
    // 每一段都带记号 zq:输出里出现记号 = 路径的某一段漏出来了
    const segment = fc
      .string({ unit: 'grapheme', maxLength: 6 })
      .map((s) => `zq${s.replaceAll('/', '')}`);
    const abs = fc
      .tuple(
        fc.constantFrom('', '/srv/kw', '/srv/store', '/srv/corpus', REPO, HOME, '~'),
        fc.array(segment, { minLength: 1, maxLength: 4 }),
      )
      .map(([base, segs]) => `${base}/${segs.join('/')}`);
    const lead = fc.oneof(
      fc.constant(''),
      fc
        .tuple(
          fc.string({ unit: 'grapheme', maxLength: 8 }).filter((s) => !s.includes('zq')),
          fc.constantFrom(
            ' ',
            ':',
            '=',
            '(',
            "'",
            '"',
            ',',
            '打开',
            'file://',
            'sources[0].',
            '/srv/kw/data/a ',
          ),
        )
        .map(([a, b]) => `${a}${b}`),
    );
    const dirty = fc.tuple(lead, abs).map(([a, b]) => `${a}${b}`);
    const wraps = fc.array(fc.constantFrom('value', 'key', 'array', 'sibling'), { maxLength: 10 });
    await holds(
      fc.property(dirty, wraps, fc.boolean(), (s, ws, known) => {
        let v: unknown = s;
        for (const w of ws)
          v =
            w === 'value'
              ? { reason: v }
              : w === 'key'
                ? { [s]: v }
                : w === 'array'
                  ? [1, v]
                  : { path: v, cause: s };
        const line = errorLine(
          { code: 'E_X', detail: { d: v, keep: 'bad_mode' } },
          known ? ROOTS : {},
        );
        // 同时要留得住非路径字段:整份清空不算通过
        return (
          line.startsWith('error: E_X {') &&
          line.includes('"keep":"bad_mode"') &&
          !line.includes('zq')
        );
      }),
      { numRuns: 1000 },
    );
  });
});

/** 把错误 detail 拼成 stderr 行的写法(只有 error-line.ts 可以有)。 */
const RENDERS_DETAIL = new RegExp(
  [
    String.raw`(?:canonicalJson|JSON\.stringify)\([\w.?]*\.detail\b`,
    // 模板串:`error: ${code}` 与 `error: E_XXX ${…}`
    String.raw`error: (?:E_[A-Z_]+ )?\$\{`,
    // 拼接:'error: ' + x、'error: E_XXX ' + x
    String.raw`['"\x60]error: (?:E_[A-Z_]+ ?)?['"\x60]\s*(?:\+|\.concat\()`,
  ].join('|'),
);

describe('漏网异常与集中一处', () => {
  it('守护正则认得各种拼法,不误伤固定字面量行', () => {
    for (const bad of [
      'w(`error: ${e.code} x`)',
      'w(`error: E_CONFIG ${canonicalJson(d)}\\n`)',
      'w(canonicalJson(err.detail))',
      'w(JSON.stringify(e.detail))',
      "w('error: ' + e.code)",
      "w('error: E_CONFIG ' + d)",
      'w("error: E_CONFIG ".concat(d))',
    ])
      expect(RENDERS_DETAIL.test(bad), bad).toBe(true);
    for (const ok of [
      'w(\'error: E_REGISTRY {"reason":"result_io"}\\n\')',
      "const t = { not_found: 'error: not found' };",
      'w(JSON.stringify(report))',
    ])
      expect(RENDERS_DETAIL.test(ok), ok).toBe(false);
  });

  it('M-ERRLINE-CRASH:未捕获异常 / 未处理拒绝只出固定一行,退出码 1', () => {
    const handlers = new Map<string, () => void>();
    const out: string[] = [];
    const codes: number[] = [];
    const host: CrashHost = {
      on: (ev, fn) => handlers.set(ev, fn),
      stderr: { write: (t) => out.push(t) },
      exit: (c) => codes.push(c),
    };
    installCrashGuard(host);
    expect([...handlers.keys()].sort()).toEqual(['uncaughtException', 'unhandledRejection']);
    for (const fn of handlers.values()) fn();
    expect(out).toEqual(['error: E_INTERNAL {}\n', 'error: E_INTERNAL {}\n']);
    expect(codes).toEqual([1, 1]);
  });

  it('src/ 里只有 error-line.ts 把错误 detail 拼成 stderr 行;bin.ts 装了兜底', () => {
    const root = join(PKG_ROOT, 'src');
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    const offenders = files.filter((f) => {
      const text = readFileSync(join(root, f), 'utf8');
      return RENDERS_DETAIL.test(text);
    });
    expect(offenders).toEqual(['cli/error-line.ts']);
    expect(readFileSync(join(root, 'cli/bin.ts'), 'utf8')).toContain('installCrashGuard({');
  });
});
