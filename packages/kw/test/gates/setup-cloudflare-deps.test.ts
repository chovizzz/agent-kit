/**
 * 依赖闸(KW6 6b3-4,CONTRACT §20.21 第 2 条):
 *  - 管理接口发送端 `createHttpsAdminSend` 只在发送端模块与 `cli/setup.ts`;`'POST'` 只在发送端方法集与管理接口端口。
 *  - 测试缝 `CliHost.cloudflareSetup` 只由 `cli/setup.ts` 读,生产组合根 `cli/bin.ts` 不设。
 *  - `setup/` 下的 cloudflare 五个文件不引任何内置模块(网络、子进程、文件系统都经端口),不引清除与删除端口。
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/** HTTP 方法字面量:单引号、双引号、反引号都算。 */
const POST = /['"`]POST['"`]/;
const DELETE = /['"`]DELETE['"`]/;
/** 去注释:按语法解析后重印,字符串与正则字面量里的 `//` 不会把后面的代码一起吃掉。 */
const printer = ts.createPrinter({ removeComments: true });
const stripped = new Map<string, string>();
function strip(s: string): string {
  let out = stripped.get(s);
  if (out === undefined) {
    out = printer.printFile(ts.createSourceFile('x.ts', s, ts.ScriptTarget.Latest));
    stripped.set(s, out);
  }
  return out;
}
/** 清除(带 DELETE)的发送端与类型名。 */
const PURGE_SEND = /\b(createHttpsPurgeSend|PurgeHttpSend|PurgeHttpRequest)\b/;
const SRC = srcFiles();
const CF_SETUP = [
  'setup/cf-api.ts',
  'setup/cloudflare.ts',
  'setup/secret-store.ts',
  'setup/tokens.ts',
  // 6b3-5:Worker 打包产物收集器(读文件经注入的读取口)
  'setup/worker-bundle.ts',
];

/** 代码(去注释)里命中 `re` 而不在 `allowed` 里的文件。 */
function mentionViolations(
  files: ReadonlyArray<{ rel: string; text: string }>,
  re: RegExp,
  allowed: readonly string[],
): string[] {
  return files.filter((f) => re.test(strip(f.text)) && !allowed.includes(f.rel)).map((f) => f.rel);
}

describe('依赖闸:setup cloudflare(§20.21)', () => {
  it('扫描不是空转:五个文件都在', () => {
    expect(CF_SETUP.filter((r) => !SRC.some((f) => f.rel === r))).toEqual([]);
  });

  it('管理接口发送端只在发送端模块与 cli/setup.ts,两处都确实在用', () => {
    const allowed = ['object/https-send.ts', 'cli/setup.ts'];
    expect(mentionViolations(SRC, /\bcreateHttpsAdminSend\b/, allowed)).toEqual([]);
    for (const r of allowed)
      expect(strip(SRC.find((f) => f.rel === r)?.text ?? ''), r).toMatch(
        /\bcreateHttpsAdminSend\b/,
      );
  });

  it("'POST' 只在发送端方法集与管理接口端口", () => {
    // 既有例外:模型网关传输在本块之前就用 POST;按出现次数钉死,新增一处即红
    const transport = 'adapters/http-transport.ts';
    expect(
      mentionViolations(SRC, POST, ['object/https-send.ts', 'setup/cf-api.ts', transport]),
    ).toEqual([]);
    const text = strip(SRC.find((f) => f.rel === transport)?.text ?? '');
    expect(text.match(new RegExp(POST, 'g'))).toHaveLength(4);
  });

  it('测试缝 cloudflareSetup 只由 cli/setup.ts 读;cli/bin.ts 不设', () => {
    const bin = SRC.find((f) => f.rel === 'cli/bin.ts');
    expect(bin).toBeDefined();
    expect(bin?.text).not.toMatch(/cloudflareSetup/);
    expect(
      SRC.filter((f) => f.rel !== 'cli/host.ts' && /\bcloudflareSetup\b/.test(f.text)).map(
        (f) => f.rel,
      ),
    ).toEqual(['cli/setup.ts']);
  });

  it('cloudflare 的 setup 文件不引内置模块,不引清除与删除端口', () => {
    for (const r of CF_SETUP) {
      const f = SRC.find((x) => x.rel === r);
      const specs = importsOf(f?.text ?? '');
      expect(
        specs.filter((s) => s.startsWith('node:') || !s.startsWith('.')),
        r,
      ).toEqual([]);
      expect(
        specs.filter((s) => /purge/.test(s)),
        r,
      ).toEqual([]);
      const code = strip(f?.text ?? '');
      expect(/\bObject(Auth)?PurgeStore\b/.test(code) || DELETE.test(code), r).toBe(false);
    }
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-NO-PURGE-SEND
  it('cloudflare 的 setup 文件不引用清除发送端', () => {
    for (const r of CF_SETUP)
      expect(PURGE_SEND.test(strip(SRC.find((x) => x.rel === r)?.text ?? '')), r).toBe(false);
    for (const n of ['createHttpsPurgeSend', 'PurgeHttpSend', 'PurgeHttpRequest'])
      expect(PURGE_SEND.test(strip(`import { ${n} } from '../object/https-send.js';`)), n).toBe(
        true,
      );
  });

  it('负:字符串里的 `//` 不让同一行后面的代码逃过扫描', () => {
    const text = "const a = 'x // y'; const m = 'POST'; createHttpsAdminSend();";
    const hidden = [{ rel: 'cli/pull.ts', text }];
    expect(mentionViolations(hidden, POST, [])).toEqual(['cli/pull.ts']);
    expect(mentionViolations(hidden, /\bcreateHttpsAdminSend\b/, [])).toEqual(['cli/pull.ts']);
  });

  it('钥匙串端口只用子进程端口类型,不引子进程驱动', () => {
    const f = SRC.find((x) => x.rel === 'setup/secret-store.ts');
    expect(importsOf(f?.text ?? '')).toEqual(['../ports/process.js']);
  });

  it('负:越界提及与越界导入都被发现', () => {
    expect(
      mentionViolations(
        [{ rel: 'cli/pull.ts', text: 'const s = createHttpsAdminSend();' }],
        /\bcreateHttpsAdminSend\b/,
        ['object/https-send.ts', 'cli/setup.ts'],
      ),
    ).toEqual(['cli/pull.ts']);
    for (const q of ["'", '"', '`']) {
      expect(
        mentionViolations([{ rel: 'object/s3.ts', text: `const m = ${q}POST${q};` }], POST, [
          'object/https-send.ts',
          'setup/cf-api.ts',
        ]),
      ).toEqual(['object/s3.ts']);
      expect(DELETE.test(`${q}DELETE${q}`)).toBe(true);
    }
    // 注释里的提及不算
    expect(
      mentionViolations(
        [{ rel: 'cli/pull.ts', text: '// createHttpsAdminSend' }],
        /\bcreateHttpsAdminSend\b/,
        [],
      ),
    ).toEqual([]);
  });
});
