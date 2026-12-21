/**
 * V1.5 块 i:隐私守卫(计划 §8)。`test/rsi/calib/**`(含将来放进来的夹具)不含 HOME 路径、邮箱、凭据形态串、读 HOME 的调用。
 * 模式在运行时用片段拼装,本文件源码里没有会命中这些模式(或 A10 扫描)的字面量;
 * 守卫不是空集恒真:先证明每条模式对运行时拼出的样例都命中、对良性串不命中,再用临时夹具树证明扫描函数能抓到,最后才扫真实目录。
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as safe from '../../../src/io/safe-fs.js';
import { REPO_ROOT, makeTempDir } from '../../helpers/tmp.js';
import { loadTree, writeTree } from './inert-fs.js';
import type { IoContext } from '../../../src/io/paths.js';

const j = (...parts: string[]): string => parts.join('');

/** 名字 → 模式(片段拼装) */
const PATTERNS: Record<string, RegExp> = {
  home_users_path: new RegExp(j('/Us', 'ers/[A-Za-z0-9._-]+')),
  home_linux_path: new RegExp(j('/ho', 'me/[A-Za-z0-9._-]+')),
  home_windows_path: new RegExp(j('[A-Za-z]:[\\\\/]+Us', 'ers[\\\\/]'), 'i'),
  home_read_call: new RegExp(
    j('(?:os\\.)?hom', 'edir\\(|process\\.env\\??\\.HO', 'ME\\b|env\\[.HO', 'ME.\\]'),
  ),
  email: new RegExp(j('[A-Za-z0-9._%+-]+', '@', '[A-Za-z0-9-]+\\.[A-Za-z]{2,}')),
  api_key_sk: new RegExp(j('\\bs', 'k-[A-Za-z0-9_-]{20,}')),
  github_token: new RegExp(j('\\bgh[pousr]', '_[A-Za-z0-9]{30,}|github', '_pat_[A-Za-z0-9_]{20,}')),
  aws_key: new RegExp(j('\\bAK', 'IA[0-9A-Z]{16}\\b')),
  slack_token: new RegExp(j('\\bxo', 'x[abprs]-[A-Za-z0-9-]{10,}')),
  pem_block: new RegExp(j('-----BEGIN [A-Z ]*PRIV', 'ATE KEY-----')),
  jwt: new RegExp(j('\\bey', 'J[A-Za-z0-9_-]{8,}\\.ey', 'J[A-Za-z0-9_-]{8,}\\.')),
  bearer: new RegExp(j('Bear', 'er\\s+[A-Za-z0-9._~+/-]{20,}'), 'i'),
  assigned_secret: new RegExp(
    j(
      '(?:api[_-]?key|sec',
      'ret|tok',
      'en|passw(?:or)?d)[\'"]?\\s*[:=]\\s*[\'"][A-Za-z0-9+/_-]{16,}[\'"]',
    ),
    'i',
  ),
  long_mixed_token: new RegExp(
    j('\\b(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\\d)', '[A-Za-z0-9]{32,}\\b'),
  ),
};

/** 运行时拼出的违规样例:每条模式至少一个(源码里没有完整字面量) */
const MIXED = 'aB3'.repeat(12);
/** 字母后移一位存放、运行时还原:A10 的脱敏器会把相邻字符串片段拼起来看,关键词片段因此不能以原形出现在源码里 */
const k = (s: string): string =>
  s.replace(/[A-Za-z]/g, (c) => {
    const b = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - b + 25) % 26) + b);
  });
const VIOLATIONS: Record<string, string> = {
  home_users_path: j('/Us', 'ers/', 'someone', '/work'),
  home_linux_path: j('/ho', 'me/', 'someone', '/work'),
  home_windows_path: j('C:\\', 'Us', 'ers\\', 'someone'),
  home_read_call: j('const h = os.hom', 'edir();'),
  email: j('someone', '@', 'example', '.org'),
  api_key_sk: j('s', 'k-', MIXED),
  github_token: j('gh', 'p_', MIXED),
  aws_key: j(k('BL'), k('JB'), 'ABCDEFGH12345678'),
  slack_token: j(k('yp'), k('yc'), '-', '1234567890-abcdef'),
  pem_block: j('-----BEGIN RSA ', k('QSJW'), k('BUF'), ' ', k('LFZ'), '-----'),
  jwt: j(k('fz'), 'JhbGciOiJIUzI1', '.', k('fz'), 'JzdWIiOiIxMjM0', '.sig'),
  bearer: j('Bear', 'er ', MIXED),
  assigned_secret: j(
    'const ',
    k('bqj'),
    k('Lfz'),
    ' = { ',
    k('upl'),
    k('fo'),
    ": '",
    MIXED,
    "' };",
  ),
  long_mixed_token: MIXED + MIXED,
};
/** 良性内容:合成数据常见形状,不得误报 */
const BENIGN = [
  "import { describe, it } from 'vitest';",
  "const id = 'ra_0123456789ab';",
  "const ns = 'rsi-calib-v1';",
  "const sig = { kind: 'tool', tool_name: 'Bash' };",
  'const seed = 20261221; // 固定种子',
  "const cluster = '0123456789ab';",
  "const t = '2026-12-20T08:00:00.000Z';",
  'const hex = "a".repeat(64);',
];

interface Hit {
  file: string;
  pattern: string;
}
function scan(files: ReadonlyMap<string, string>): Hit[] {
  const hits: Hit[] = [];
  for (const [file, text] of files) {
    for (const [pattern, re] of Object.entries(PATTERNS)) {
      if (re.test(text)) hits.push({ file, pattern });
    }
  }
  return hits.sort((a, b) => (a.file + a.pattern).localeCompare(b.file + b.pattern));
}

const tmpDirs: Array<{ ctx: IoContext; dir: string }> = [];
afterAll(async () => {
  for (const t of tmpDirs) await safe.remove(t.ctx, t.dir);
});

describe('模式自检(守卫不是空集恒真)', () => {
  it('每条模式都有对应的违规样例,且样例命中该模式', () => {
    expect(Object.keys(VIOLATIONS).sort()).toEqual(Object.keys(PATTERNS).sort());
    for (const [name, re] of Object.entries(PATTERNS)) {
      expect(re.test(VIOLATIONS[name] as string), name).toBe(true);
    }
  });

  it('补充形态:bearer 不分大小写;Windows 路径接受正斜杠;读 HOME 接受可选链', () => {
    const extra: Array<[string, string]> = [
      ['bearer', j(k('cfbsfs'), ' ', MIXED)],
      ['home_windows_path', j('C:/', 'Us', 'ers/', 'someone')],
      ['home_windows_path', j('c:\\\\', 'Us', 'ers\\\\', 'someone')],
      ['home_read_call', j('const h = process.env?.HO', 'ME;')],
    ];
    for (const [name, text] of extra) {
      expect((PATTERNS[name] as RegExp).test(text), `${name}: ${text}`).toBe(true);
    }
  });

  it('良性合成数据不误报', () => {
    for (const text of BENIGN) {
      expect(scan(new Map([['x.ts', text]])), text).toEqual([]);
    }
  });

  it('运行时造临时夹具树:违规文件被逐一抓到,干净文件不报', async () => {
    const t = await makeTempDir('inert-privacy-');
    tmpDirs.push(t);
    const files: Record<string, string> = { 'test/rsi/calib/clean.ts': BENIGN.join('\n') + '\n' };
    for (const [name, text] of Object.entries(VIOLATIONS)) {
      files[`test/rsi/calib/bad-${name}.ts`] = `${text}\n`;
    }
    await writeTree(t.ctx, t.dir, files);
    const tree = await loadTree(t.dir, 'test/rsi/calib', () => true);
    expect(tree.size).toBe(Object.keys(files).length);
    const hits = scan(tree);
    for (const name of Object.keys(VIOLATIONS)) {
      expect(
        hits.some((h) => h.file === `test/rsi/calib/bad-${name}.ts` && h.pattern === name),
        name,
      ).toBe(true);
    }
    expect(hits.some((h) => h.file === 'test/rsi/calib/clean.ts')).toBe(false);
  });

  it('夹具 JSON 同样被扫(扫描不挑扩展名)', async () => {
    const t = await makeTempDir('inert-privacy-json-');
    tmpDirs.push(t);
    await writeTree(t.ctx, t.dir, {
      'test/rsi/calib/fixtures/a.json': JSON.stringify({ path: VIOLATIONS['home_users_path'] }),
    });
    const hits = scan(await loadTree(t.dir, 'test/rsi/calib', () => true));
    expect(hits).toEqual([{ file: 'test/rsi/calib/fixtures/a.json', pattern: 'home_users_path' }]);
  });
});

describe('真实目录 test/rsi/calib/**', () => {
  it('每个文件都零命中(本目录至少含惰性闸自己的六个文件)', async () => {
    const tree = await loadTree(REPO_ROOT, 'test/rsi/calib', () => true);
    expect(tree.size).toBeGreaterThanOrEqual(6);
    for (const must of [
      'inert.chain.test.ts',
      'inert.imports.test.ts',
      'inert.privacy.test.ts',
      'inert.schema.test.ts',
      'inert-graph.ts',
      'inert-fs.ts',
    ]) {
      expect(tree.has(`test/rsi/calib/${must}`), must).toBe(true);
    }
    expect(scan(tree)).toEqual([]);
  });
});
