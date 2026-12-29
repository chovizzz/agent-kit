import { describe, expect, it } from 'vitest';
import { MERGER_RULES_VERSION } from '../../src/merge/merger.js';
import { KwError } from '../../src/ports/errors.js';
import type { Fact, Manifest } from '../../src/ports/types.js';
import { checkLinks, scanPage } from '../../src/render/check.js';
import { assignSlugs, displayKey, paginate, render } from '../../src/render/renderer.js';
import { esc, fenced, fenceOf, relPath, slugOf, slugify } from '../../src/render/text.js';
import { MAX_PAGE_BYTES, NAV_RESERVE } from '../../src/render/types.js';
import type { RenderContext } from '../../src/render/types.js';
import { sha256Hex, canonicalJson } from '../../src/util/hash.js';
import { makeKit } from '../helpers/records.js';
import type { RecSpec } from '../helpers/records.js';

const kit = makeKit();
const MANIFEST = {
  kw_contract: 1,
  snapshot_id: 'g00000001-aaaaaaaa',
  generation: 1,
  created_at: '2026-06-01T08:00:00Z',
  project: 'demo',
  corpus: 'fixture',
} as unknown as Manifest;

const ctxOf = (over: Partial<RenderContext> = {}): RenderContext => ({
  project: 'demo',
  language: 'zh',
  snapshot: MANIFEST,
  release_id: 'g00000001-aaaaaaaa.r000',
  revision: 0,
  merger_version: MERGER_RULES_VERSION,
  curator_ids: [],
  contrib: { merger_version: MERGER_RULES_VERSION, keys: {} },
  gaps: { counts: {}, block_ids: {} },
  ...over,
});
const factsOf = (specs: RecSpec[]): Fact[] => kit.merge(specs.map((s) => kit.rec(s))).facts;
const text = (r: ReturnType<typeof render>, path: string): string => {
  const f = r.files.find((x) => x.path === path);
  if (!f) throw new Error(`no ${path}`);
  return new TextDecoder().decode(f.bytes);
};
const paths = (r: ReturnType<typeof render>): string[] => r.files.map((f) => f.path);

describe('确定性(§10.1)', () => {
  const specs: RecSpec[] = [
    { value: 'done', key: 'alpha', attribute: 'status' },
    { value: 'todo', key: 'beta', attribute: 'status' },
    { value: 'x', key: 'beta', attribute: 'owner', authority: 90 },
  ];
  it('同输入逐字节相同输出;输入事实顺序不影响输出', () => {
    const facts = factsOf(specs);
    const a = render(facts, ctxOf());
    const b = render([...facts].reverse(), ctxOf());
    expect(paths(a)).toEqual(paths(b));
    for (const f of a.files)
      expect(
        Buffer.from(f.bytes).equals(Buffer.from(b.files.find((x) => x.path === f.path)!.bytes)),
      ).toBe(true);
  });
  it('页面不含构建时间,只含快照 created_at;换行均为 \\n', () => {
    const r = render(factsOf(specs), ctxOf());
    for (const f of r.files) {
      const t = new TextDecoder().decode(f.bytes);
      expect(t).not.toContain('\r');
    }
    expect(text(r, 'index.md')).toContain('2026-06-01T08:00:00Z');
  });
  it('文件清单:index / SKILL / conflicts / gaps / facts / contrib / RELEASE / 实体页', () => {
    const p = paths(render(factsOf(specs), ctxOf()));
    for (const must of [
      'index.md',
      'SKILL.md',
      'conflicts.md',
      'gaps.md',
      'facts.json',
      'contrib.json',
      'RELEASE.json',
    ])
      expect(p).toContain(must);
    expect(p.filter((x) => x.startsWith('entities/task/'))).toHaveLength(2);
    expect([...p]).toEqual([...p].sort());
  });
});

describe('凭陈述现行的行(§24 第 20 条)', () => {
  it('页面与 facts.json 都写明原因,两种语言;明示现行的行文字不变;RELEASE.json 键集不变', () => {
    const facts = factsOf([
      { value: 'done', key: 'alpha', stated: true },
      { value: 'todo', key: 'beta' },
    ]);
    for (const [language, said, explicit] of [
      ['zh', '来源这样写且已核对', '有明确生效语句且无更高权威异议'],
      ['en', 'stated by the source and verified', 'explicit effective statement, no higher'],
    ] as const) {
      const r = render(facts, ctxOf({ language }));
      const page = (key: string): string =>
        text(r, paths(r).find((p) => p.startsWith('entities/') && p.includes(key)) ?? '');
      expect(page('alpha')).toContain(said);
      expect(page('alpha')).not.toContain(explicit);
      expect(page('beta')).toContain(explicit);
      expect(page('beta')).not.toContain(said);
      const json = JSON.parse(text(r, 'facts.json')) as {
        facts: Record<string, { entity: { key: string }; rows: Array<{ reason: string }> }>;
      };
      expect(
        Object.fromEntries(
          Object.values(json.facts).map((f) => [f.entity.key, f.rows.map((x) => x.reason)]),
        ),
      ).toEqual({ 'k:alpha': ['current_stated'], 'k:beta': ['current'] });
      const only = render(factsOf([{ value: 'todo', key: 'beta' }]), ctxOf({ language }));
      expect(Object.keys(r.release)).toEqual(Object.keys(only.release));
      expect(r.release).toMatchObject({ merger_version: 'kw-merge-2', kw_contract: 3 });
      expect(r.release.renderer_version).toBe('kw-render-2');
    }
  });
});

describe('RELEASE.json(§10.2)', () => {
  it('files 列出除自身外全部文件、按 path 排序;摘要与 release_sha256 可复算', () => {
    const r = render(factsOf([{ value: 'done' }]), ctxOf());
    const rel = JSON.parse(text(r, 'RELEASE.json')) as typeof r.release;
    expect(rel.files.map((f) => f.path)).toEqual(
      r.files.map((f) => f.path).filter((p) => p !== 'RELEASE.json'),
    );
    for (const f of rel.files) {
      const body = r.files.find((x) => x.path === f.path)!.bytes;
      expect(f.sha256).toBe(sha256Hex(body));
      expect(f.bytes).toBe(body.length);
    }
    const { release_sha256, ...rest } = rel;
    expect(release_sha256).toBe(sha256Hex(canonicalJson(rest)));
    expect(rel).toMatchObject({
      kw_contract: 3,
      snapshot_id: MANIFEST.snapshot_id,
      generation: 1,
      revision: 0,
    });
    expect(rel.counts).toEqual({
      facts: 1,
      current: 1,
      conflict: 0,
      unconfirmed: 0,
      superseded: 0,
    });
  });
});

describe('输出转义与锚点(§10.3)', () => {
  const evil = 'x](http://evil.test/a) <a id="f-evil"></a> | `tick` *b* _i_ #h\nline2';
  it('含 ](x)、<a id="f-…">、| 的值 / 键 / 引文不产生额外锚点或链接', () => {
    const facts = factsOf([{ value: evil, key: evil, attribute: 'status' }]);
    const r = render(facts, ctxOf());
    for (const f of r.files.filter((x) => x.path.endsWith('.md'))) {
      const s = scanPage(new TextDecoder().decode(f.bytes));
      for (const a of s.anchors) expect(a).toMatch(/^f-[0-9a-f]{24}$/);
      for (const l of s.links) expect(l.target.startsWith('http')).toBe(false);
    }
    const page = text(
      r,
      paths(r).find((p) => p.startsWith('entities/'))!,
    );
    // 值所在表格行:除分隔符外没有未转义的 |
    const row = page.split('\n').find((l) => l.startsWith('| x'))!;
    expect(row.replace(/\\\|/g, '').split('|').length).toBe(5); // 3 列 -> 首尾空 + 3 段
    expect(page).toContain('⏎');
    // 引文逐字出现在围栏块内
    expect(page).toContain(`quote ${evil} 0`);
  });
  it('esc:每个特殊字符前加反斜杠,换行换成 ⏎', () => {
    expect(esc('a|b\\c`d<e>f[g]h(i)j*k_l#m')).toBe(
      'a\\|b\\\\c\\`d\\<e\\>f\\[g\\]h\\(i\\)j\\*k\\_l\\#m',
    );
    expect(esc('a\nb\r\nc')).toBe('a ⏎ b ⏎ c');
  });
  it('围栏反引号数 = 引文中最长反引号序列 + 1,且 ≥ 3', () => {
    expect(fenceOf('plain')).toBe('```');
    expect(fenceOf('a ``` b')).toBe('````');
    expect(fenceOf('a ````` b ` c')).toBe('``````');
    expect(fenced('x ``` y')).toBe('````\nx ``` y\n````');
  });
  it('引文里的围栏样文本不闭合围栏,也不被当成链接 / 锚点', () => {
    const q = 'before\n```\n[l](gone.md#nope) <a id="f-dup"></a>\n```\nafter';
    const f = factsOf([{ value: q }]);
    const r = render(f, ctxOf()); // 不得因引文里的伪链接抛 E_RENDER_DANGLING_LINK
    const page = text(
      r,
      paths(r).find((p) => p.startsWith('entities/'))!,
    );
    expect(page).toContain('````\nquote ' + q);
    expect(scanPage(page).anchors).toHaveLength(1);
  });
  it('锚点全发布内唯一:每个事实的锚点只在其实体页出现,conflicts / gaps / index 只放链接', () => {
    const facts = factsOf([
      { value: 'a', key: 'k1', authority: 50 },
      { value: 'b', key: 'k1', authority: 50 },
      { value: 'c', key: 'k2', hedged: true },
    ]);
    const r = render(facts, ctxOf());
    const all: string[] = [];
    for (const f of r.files.filter((x) => x.path.endsWith('.md')))
      all.push(...scanPage(new TextDecoder().decode(f.bytes)).anchors);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual(facts.map((f) => f.fact_id).sort());
    expect(scanPage(text(r, 'conflicts.md')).anchors).toEqual([]);
    expect(scanPage(text(r, 'conflicts.md')).links.length).toBeGreaterThan(0);
  });
});

describe('链接核对 L2(M-RENDER-LINKS)', () => {
  it('悬空页面 / 缺失锚点 / 重复锚点 -> E_RENDER_DANGLING_LINK(退出码 5)', () => {
    const ok = new Map([
      ['a.md', '<a id="x"></a>\n[to b](b.md#y)'],
      ['b.md', '<a id="y"></a>'],
    ]);
    expect(() => checkLinks(ok)).not.toThrow();
    const missPage = new Map([['a.md', '[x](nope.md)']]);
    const missAnchor = new Map([
      ['a.md', '[x](b.md#zz)'],
      ['b.md', '<a id="y"></a>'],
    ]);
    const dup = new Map([
      ['a.md', '<a id="d"></a>'],
      ['b.md', '<a id="d"></a>'],
    ]);
    for (const m of [missPage, missAnchor, dup]) {
      let err: unknown;
      try {
        checkLinks(m);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(KwError);
      expect((err as KwError).code).toBe('E_RENDER_DANGLING_LINK');
      expect((err as KwError).exitCode).toBe(5);
    }
  });
  it('同页锚点链接 [x](#a) 解析到本页(目标为空串不得按相对路径解析成目录)', () => {
    const ok = new Map([['entities/t/a.md', '<a id="a1"></a>\n[here](#a1)']]);
    expect(() => checkLinks(ok)).not.toThrow();
    const bad = new Map([['entities/t/a.md', '<a id="a1"></a>\n[here](#zz)']]);
    expect(() => checkLinks(bad)).toThrow(KwError);
  });
  it('只核对 .md 页面:非 .md 文件(如 facts.json)里长得像链接 / 锚点的文本不参与', () => {
    const m = new Map([
      ['index.md', '<a id="dup"></a>'],
      ['facts.json', '[x](nope.md) <a id="dup"></a>'],
    ]);
    expect(() => checkLinks(m)).not.toThrow();
  });
  it('围栏内的链接 / 锚点不参与核对;相对路径按页面所在目录解析', () => {
    const m = new Map([
      ['entities/t/a.md', '[idx](../../index.md#top)\n```\n[bad](none.md)\n```'],
      ['index.md', '<a id="top"></a>'],
    ]);
    expect(() => checkLinks(m)).not.toThrow();
  });
  it('带标题的链接 [x](b.md "t") 也被核对(旧正则遇空格整条丢失 = fail-open;KW1h Seg7)', () => {
    const pages = (link: string) =>
      new Map([
        ['a.md', link],
        ['b.md', '<a id="y"></a>'],
      ]);
    for (const ok of [
      '[x](b.md "t")',
      "[x](b.md#y 'single')",
      '[x](b.md#y "t") and [z](b.md)',
      '[x](<b.md> "t")',
      '[x](b.md (paren title))',
      '[x]( b.md  "spaced" )',
    ])
      expect(() => checkLinks(pages(ok)), ok).not.toThrow();
    for (const [bad, reason] of [
      ['[x](nope.md "t")', 'missing_page'],
      ["[x](b.md#zz 'single')", 'missing_anchor'],
      ['[x](b.md#y "t") [q](nope.md "u")', 'missing_page'],
      ['[x](<nope.md> "t")', 'missing_page'],
    ] as const) {
      let err: unknown;
      try {
        checkLinks(pages(bad));
      } catch (e) {
        err = e;
      }
      expect((err as KwError | undefined)?.code, bad).toBe('E_RENDER_DANGLING_LINK');
      expect((err as KwError).detail, bad).toMatchObject({ reason });
    }
  });
  it('无法解析的 `](`(未闭合标题 / 缺右括号 / 无前导 [ )一律拒绝(fail-closed);围栏与转义文本不误伤', () => {
    const one = (text: string) => new Map([['a.md', text]]);
    for (const bad of [
      '[x](b.md "unterminated)',
      '[x](b.md "t"',
      '[x](b.md "t" extra)',
      '[x](b.md extra)',
      'orphan](b.md)',
      '[x](<b.md "t")',
    ]) {
      let err: unknown;
      try {
        checkLinks(one(bad));
      } catch (e) {
        err = e;
      }
      expect((err as KwError | undefined)?.code, bad).toBe('E_RENDER_DANGLING_LINK');
      expect((err as KwError).detail, bad).toMatchObject({ reason: 'unparsable_link' });
    }
    // 围栏里的是数据;esc() 输出的 \[ \] \( \) 不构成链接
    expect(() => checkLinks(one('```\n[x](a b "c)\n```'))).not.toThrow();
    expect(() => checkLinks(one(esc('[x](a.md "t")')))).not.toThrow();
  });
  it('尖括号目标后紧贴标题(无空白隔开)-> unparsable_link', () => {
    let err: unknown;
    try {
      checkLinks(new Map([['a.md', '[x](<b.md>"t")']]));
    } catch (e) {
      err = e;
    }
    expect((err as KwError | undefined)?.code).toBe('E_RENDER_DANGLING_LINK');
    expect((err as KwError).detail).toMatchObject({ reason: 'unparsable_link' });
  });
  it('scanPage:带标题的链接解析出目标与锚点,标题不进目标', () => {
    expect(scanPage('[x](b.md#y "t")').links).toEqual([{ target: 'b.md', anchor: 'y' }]);
    expect(scanPage("[x](#a1 't')").links).toEqual([{ target: '', anchor: 'a1' }]);
  });
  it('relPath', () => {
    expect(relPath('index.md', 'entities/t/a.md')).toBe('entities/t/a.md');
    expect(relPath('entities/t/a.md', 'index.md')).toBe('../../index.md');
    expect(relPath('entities/t/a.md', 'entities/t/a.p2.md')).toBe('a.p2.md');
  });
  it('relPath 回归(KW1h 评审小项):共同目录前缀不丢,目标更深时保留下级路径', () => {
    expect(relPath('a/x.md', 'a/b/y.md')).toBe('b/y.md');
    expect(relPath('a/b/x.md', 'a/y.md')).toBe('../y.md');
    expect(relPath('a/x.md', 'b/y.md')).toBe('../b/y.md');
  });
});

describe('slug(§10.2)', () => {
  it('slugify:NFKC 小写、非 [a-z0-9] 换 -、折叠去首尾、≤48、空则 x', () => {
    expect(slugify('Hello  World!!')).toBe('hello-world');
    expect(slugify('ＡＢＣ')).toBe('abc');
    expect(slugify('中文')).toBe('x');
    expect(slugify('a'.repeat(100))).toHaveLength(48);
    expect(slugOf('task', 'k:a')).toMatch(/^k-a-[0-9a-f]{8}$/);
    expect(slugOf('task', 'k:a', 16)).toMatch(/^k-a-[0-9a-f]{16}$/);
  });
  it('碰撞:8 位撞则两个都加长到 16 位;仍撞 -> E_RENDER_SLUG_COLLISION', () => {
    const ents = [
      { type: 't', key: 'a' },
      { type: 't', key: 'b' },
      { type: 'u', key: 'c' },
    ];
    const weak = (t: string, k: string, n: number): string =>
      (n === 8 ? 'same' : `${k}-${n}`) + (t === 'u' ? '' : '');
    const out = assignSlugs(ents, weak);
    expect(out).toEqual(['a-16', 'b-16', 'same']); // 同类型下撞了的两个加长;另一类型的同名不算碰撞
    expect(() => assignSlugs(ents, () => 'always')).toThrow(KwError);
    try {
      assignSlugs(ents, () => 'always');
    } catch (e) {
      expect((e as KwError).code).toBe('E_RENDER_SLUG_COLLISION');
    }
  });
  it('displayKey:命名空间前缀不展示', () => {
    expect(displayKey('k:alpha')).toBe('alpha');
    expect(displayKey('d:ff00:alpha#3')).toBe('alpha#3');
    expect(displayKey('r:ff00:#2')).toBe('(redacted)');
  });
});

describe('单页 ≤ 100 KB 的拆分(§10.4)', () => {
  const bigSpecs = (n: number): RecSpec[] =>
    Array.from({ length: n }, (_, i) => ({
      value: `v${i} ` + 'z'.repeat(900),
      key: 'alpha',
      attribute: `a${String(i).padStart(3, '0')}`,
    }));
  it('超出则开新页:每页 ≤ MAX_PAGE_BYTES,页首尾有上一页 / 下一页,index 列出全部分页,facts.json 的 page 指向所在分页', () => {
    const facts = factsOf(bigSpecs(160));
    const r = render(facts, ctxOf());
    const entityPages = paths(r).filter((p) => p.startsWith('entities/task/'));
    expect(entityPages.length).toBeGreaterThanOrEqual(2);
    expect(entityPages.some((p) => p.endsWith('.p2.md'))).toBe(true);
    for (const f of r.files) expect(f.bytes.length).toBeLessThanOrEqual(MAX_PAGE_BYTES * 20); // facts.json 不受 100 KB 限制
    for (const p of entityPages) {
      expect(text(r, p).length).toBeLessThan(MAX_PAGE_BYTES);
      expect(Buffer.byteLength(text(r, p))).toBeLessThanOrEqual(MAX_PAGE_BYTES);
    }
    const p1 = text(
      r,
      entityPages.find((p) => !p.includes('.p'))!,
    );
    expect(p1).toContain('第 1 /');
    expect(p1).toMatch(/\[下一页\]\(.+\.p2\.md\)/);
    const idx = text(r, 'index.md');
    for (const p of entityPages) expect(idx).toContain(p.split('/').pop()!);
    const fj = JSON.parse(text(r, 'facts.json')) as {
      facts: Record<string, { page: string; anchor: string }>;
    };
    for (const f of facts) {
      const rec = fj.facts[f.fact_id]!;
      expect(text(r, rec.page)).toContain(`<a id="${rec.anchor}"></a>`);
    }
    // 每个事实块完整落在同一页(单元不可再拆)
    for (const p of entityPages) {
      const t = text(r, p);
      expect((t.match(/<a id=/g) ?? []).length).toBe((t.match(/\*\*证据\*\*/g) ?? []).length);
    }
  });
  it('单个单元自身超过 MAX_PAGE_BYTES − NAV_RESERVE -> E_RENDER_OVERSIZE_UNIT(失败,不截断)', () => {
    const f = factsOf([{ value: 'x' }]);
    f[0]!.rows[0]!.evidence[0]!.quote = 'q'.repeat(MAX_PAGE_BYTES);
    expect(() => render(f, ctxOf())).toThrow(KwError);
    try {
      render(f, ctxOf());
    } catch (e) {
      expect((e as KwError).code).toBe('E_RENDER_OVERSIZE_UNIT');
      expect((e as KwError).exitCode).toBe(5);
    }
  });
  it('paginate 阈值:累计 + 下一个单元 > MAX − NAV_RESERVE 时开新页(M-RENDER-PAGINATE 的函数级见证)', () => {
    const unit = 'u'.repeat(30_000);
    const pages = paginate('p.md', '# h', [unit, unit, unit, unit], 'zh');
    expect(pages.map((p) => p.count)).toEqual([3, 1]); // 3 × 30000 + 页眉 < 100 KB − 2 KB;4 个超
    expect(pages.map((p) => p.path)).toEqual(['p.md', 'p.p2.md']);
    for (const p of pages)
      expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(
        MAX_PAGE_BYTES - NAV_RESERVE + NAV_RESERVE,
      );
    expect(() => paginate('p.md', '# h', ['u'.repeat(MAX_PAGE_BYTES - NAV_RESERVE)], 'zh')).toThrow(
      KwError,
    );
  });
  // 边界用例:页眉 '# h' 占 3 字节 + 1 个换行 = HEAD;每个单元占 字节数 + 1
  const LIMIT = MAX_PAGE_BYTES - NAV_RESERVE;
  const HEAD = 4;
  it('paginate 边界:累计 + 下一个单元恰好 == 上限 -> 仍在同一页;超 1 字节 -> 开新页', () => {
    const first = 'a'.repeat(50_000 - 1); // n1 = 50000
    const fits = 'b'.repeat(LIMIT - HEAD - 50_000 - 1); // HEAD + n1 + n2 == LIMIT
    expect(paginate('p.md', '# h', [first, fits], 'zh').map((p) => p.count)).toEqual([2]);
    expect(paginate('p.md', '# h', [first, fits + 'b'], 'zh').map((p) => p.count)).toEqual([1, 1]);
  });
  it('paginate 边界:单个单元 页眉 + 单元 == 上限 -> 可装(单页);再多 1 字节 -> E_RENDER_OVERSIZE_UNIT', () => {
    const exact = 'u'.repeat(LIMIT - HEAD - 1);
    expect(paginate('p.md', '# h', [exact], 'zh').map((p) => p.count)).toEqual([1]);
    expect(() => paginate('p.md', '# h', [exact + 'u'], 'zh')).toThrow(KwError);
  });
  it('paginate 按 UTF-8 字节计长而非字符数:多字节单元在字符数口径下本可同页,字节口径下必须分页', () => {
    const cjk = '汉'.repeat(16_000); // 48000 字节 / 16000 字符
    expect(paginate('p.md', '# h', [cjk, cjk, cjk], 'zh').map((p) => p.count)).toEqual([2, 1]);
  });
  it('paginate 开新页后累计重置为页眉长度:后继单元继续装入新页,不是每页一个', () => {
    const unit = 'u'.repeat(30_000);
    expect(
      paginate('p.md', '# h', [unit, unit, unit, unit, unit], 'zh').map((p) => p.count),
    ).toEqual([3, 2]);
  });
  it('paginate 导航:第 2 页带「上一页」指向第 1 页,第 1 页没有;末页没有「下一页」', () => {
    const unit = 'u'.repeat(30_000);
    const pages = paginate('p.md', '# h', [unit, unit, unit, unit, unit], 'zh');
    const [p1, p2] = pages as [(typeof pages)[number], (typeof pages)[number]];
    expect(p1.text).toContain('[下一页](p.p2.md)');
    expect(p1.text).not.toContain('上一页');
    expect(p2.text).toContain('[上一页](p.md)');
    expect(p2.text).not.toContain('下一页');
    expect(p2.text).toContain('第 2 / 2 页');
  });
});

describe('证据折叠、整理器与缺口', () => {
  it('每行证据数上限 20:超出折叠为「另 N 条」,facts.json 全量保留', () => {
    const specs: RecSpec[] = Array.from({ length: 25 }, (_, n) => ({
      value: 'same',
      n,
      key: 'alpha',
    }));
    const facts = factsOf(specs);
    const r = render(facts, ctxOf());
    const page = text(
      r,
      paths(r).find((p) => p.startsWith('entities/'))!,
    );
    expect((page.match(/^- 行 /gm) ?? []).length).toBe(21); // 20 条证据 + 1 条折叠说明
    expect(page).toContain('另 5 条');
    expect(r.notes.evidence_folded).toBe(5);
    const fj = JSON.parse(text(r, 'facts.json')) as {
      facts: Record<string, { rows: Array<{ evidence: unknown[] }> }>;
    };
    expect(Object.values(fj.facts)[0]!.rows[0]!.evidence).toHaveLength(25);
  });
  it('整理器只能返回 fact_id:未知 id 丢弃并计数 curator_unknown_id;已知的进「重点事实」', () => {
    const facts = factsOf([
      { value: 'a', key: 'k1' },
      { value: 'b', key: 'k2' },
    ]);
    const known = facts[0]!.fact_id;
    const r = render(facts, ctxOf({ curator_ids: ['f-nope', known, known, '<script>'] }));
    expect(r.notes.curator_unknown_id).toBe(2);
    const idx = text(r, 'index.md');
    expect(idx).toContain('重点事实');
    expect(idx).not.toContain('f-nope');
    expect(idx).not.toContain('<script>');
    expect((idx.match(new RegExp(`#${known}`, 'g')) ?? []).length).toBe(1);
  });
  it('conflicts.md 只含 conflict 与低权威异议;gaps.md 含缺口计数(只给计数与块 id)', () => {
    const facts = factsOf([
      { value: 'a', key: 'k1', authority: 50 },
      { value: 'b', key: 'k1', authority: 50 },
      { value: 'c', key: 'k2', authority: 90 },
      { value: 'd', key: 'k2', authority: 10 },
      { value: 'e', key: 'k3' },
    ]);
    const r = render(
      facts,
      ctxOf({
        gaps: {
          counts: { semantic_unsupported: 2, quote_not_found: 1 },
          block_ids: { semantic_unsupported: ['b1', 'b2'] },
        },
      }),
    );
    const c = text(r, 'conflicts.md');
    const conflictFacts = facts.filter((f) => f.outcome === 'conflict' || f.flags.dissent);
    expect(conflictFacts).toHaveLength(2);
    for (const f of conflictFacts) expect(c).toContain(f.fact_id);
    const k3 = facts.find((f) => f.entity_key === 'k:k3')!;
    expect(c).not.toContain(k3.fact_id);
    const g = text(r, 'gaps.md');
    expect(g).toContain('semantic\\_unsupported: 2');
    expect(g).toContain('`b1`');
    expect(g).toContain('quote\\_not\\_found: 1');
  });
  it('en 语言页面:文案切换', () => {
    const r = render(factsOf([{ value: 'a' }]), ctxOf({ language: 'en' }));
    expect(text(r, 'SKILL.md')).toContain('how to use this wiki');
    expect(text(r, 'index.md')).toContain('Snapshot time');
  });
});
