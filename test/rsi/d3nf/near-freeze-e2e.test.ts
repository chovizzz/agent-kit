/**
 * D3-nf(W0-50 占位)组合验收:**生产常量**(不传 `algo`、不传 `threshold`)下,
 *  真 `makeNearFpCapabilitySource` → `ready` → 真 `makeNearFpSource.forVeto`(HEAD 原子文件重算草图)→ 落账形状的黑名单项 → 真 `makeProductionFactsProvider.promoteFacts`:
 *  原文 / 扩写 / 大小写标点扰动的候选被近似匹配(blacklisted = true),无关候选不被匹配;对照臂(显式传未冻结 `algo`)只做精确匹配。
 * 装配形状:`assemble-growth.ts` 构造 FactsProvider 时传 `near` 且不带 `threshold` 覆写、`assemble-near.ts` 的 `makeNearSourceFor` 调用不传 `algo`(读真源码,带负例)。
 * 生产能力表 / 契约集合里 `near_fp_producer` 为真;相位常量由 V1a 提相位 PR 提到 1(本块不动它)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { RsiBlacklistItem } from '../../../src/contracts/rsi-store.js';
import {
  RSI_PRODUCTION_WIRED_CAPS,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import { RSI_AUTO_PHASE } from '../../../src/contracts/rsi.js';
import { readTextSync } from '../../../src/io/read-fs.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import { makeProductionFactsProvider } from '../../../src/rsi/personal/facts/production-facts.js';
import type { FpKeyPort } from '../../../src/rsi/personal/fp/fp-ports.js';
import {
  NEAR_ALGO,
  makeNearFpProducer,
  makeNearHasher,
} from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { emptyLedger, fingerprintOf, makeWorld, readersOf } from '../d1a/facts-world.js';
import { BODY, NOW } from '../personal/w3-fixture.js';
import { ROOT } from '../closure-util.js';

const fpKey: FpKeyPort = {
  read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
  ensure: async () => 'exists',
};
const producer = makeNearFpProducer(TEST_KEY);
const prodCapability = () => makeNearFpCapabilitySource({ producer, fpKey });
const unfrozenCapability = () =>
  makeNearFpCapabilitySource({
    producer,
    fpKey,
    algo: { version: NEAR_ALGO.version, frozen: false, threshold: NEAR_ALGO.threshold },
  });

/** 被否决的原子(= 夹具世界里 HEAD 的原子文件);其它字段与候选不同,让精确匹配不会命中 */
async function vetoedItem(): Promise<RsiBlacklistItem> {
  const w = makeWorld();
  const v = await makeNearFpSource({
    capability: prodCapability(),
    producer,
    headAtoms: { read: async () => w.headText },
  }).forVeto(w.rec);
  if (v.kind !== 'ready') throw new Error(`夹具错误:生产常量下应 ready,实际 ${JSON.stringify(v)}`);
  return {
    candidate_id: `ra_${'9'.repeat(12)}`,
    content_sha256: '9'.repeat(64),
    fp_hmac: '9'.repeat(16),
    near_fp: [...v.near],
    at: '2026-11-01T00:00:00Z',
    vetoed_gen: 1,
  };
}

/** 候选:把 HEAD 原子文件里的三段正文逐段替换;返回该候选在生产 FactsProvider 下的 `blacklisted` */
async function blacklistedFor(
  edit: (s: string) => string,
  capability: ReturnType<typeof prodCapability>,
  item: RsiBlacklistItem,
): Promise<boolean | undefined> {
  const w = makeWorld();
  w.ledger = { ...emptyLedger(), gen: 1, blacklist: [item] };
  w.headText = edit(w.headText as string);
  const p = makeProductionFactsProvider({
    readers: readersOf(w),
    fingerprint: fingerprintOf,
    now: () => NOW,
    near: { capability, hasher: makeNearHasher(TEST_KEY) },
  });
  return (await p.promoteFacts(w.rec, w.wc))?.blacklisted;
}

/**
 * 与原文等长的「只剩代码」副本:注释、字符串 / 模板文字段、正则都抹成空格(模板里的 `${}` 表达式保留),
 * 这样找名字与配平括号时不会被它们干扰。
 */
function codeOnly(src: string): string {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true);
  const out = Array.from({ length: src.length }, () => ' ');
  const literal = (k: ts.SyntaxKind): boolean =>
    k === ts.SyntaxKind.StringLiteral ||
    k === ts.SyntaxKind.RegularExpressionLiteral ||
    (k >= ts.SyntaxKind.NoSubstitutionTemplateLiteral && k <= ts.SyntaxKind.TemplateTail);
  const visit = (n: ts.Node): void => {
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = n.getChildren(sf);
    if (children.length > 0) return children.forEach(visit);
    if (literal(n.kind)) return;
    for (let i = n.getStart(sf); i < n.getEnd(); i++) out[i] = src[i] as string;
  };
  visit(sf);
  return out.join('');
}

/** `name(` 之后到配平的 `)` 之前的实参原文(括号 / 花括号一起配平;注释与字符串里的不算);每处调用一项 */
function callArgs(src: string, name: string): string[] {
  const code = codeOnly(src);
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const i = code.indexOf(name, from);
    if (i < 0) return out;
    let depth = 1;
    let j = i + name.length;
    for (; j < code.length && depth > 0; j++) {
      const c = code[j];
      if (c === '(' || c === '{' || c === '[') depth++;
      else if (c === ')' || c === '}' || c === ']') depth--;
    }
    out.push(src.slice(i + name.length, j - 1));
    from = j;
  }
}

const EXTRA = '另外提交之前还要再核对一遍测试输出里是否出现了新的警告信息并且记录下来。';

describe('冻结后的组合验收(生产常量)', () => {
  it('forVeto 得 ready{near}(非空、升序、≤ 64);原文 / 前后缀扩写 / 大小写与标点扰动的候选被近似匹配', async () => {
    const item = await vetoedItem();
    expect(item.near_fp.length).toBeGreaterThan(0);
    expect(item.near_fp.length).toBeLessThanOrEqual(64);
    const cap = prodCapability();
    expect(await blacklistedFor((s) => s, cap, item)).toBe(true);
    expect(await blacklistedFor((s) => s.replace(BODY.do, `${BODY.do}${EXTRA}`), cap, item)).toBe(
      true,
    );
    expect(
      await blacklistedFor((s) => s.replace(BODY.verify, `${EXTRA}${BODY.verify}`), cap, item),
    ).toBe(true);
    expect(
      await blacklistedFor(
        (s) => s.replace(BODY.do, BODY.do.replace('。', '!  ').replace('pnpm test', 'PNPM  Test')),
        cap,
        item,
      ),
    ).toBe(true);
  });

  it('无关候选不被近似匹配(对照:同一世界、同一黑名单项)', async () => {
    const item = await vetoedItem();
    const cap = prodCapability();
    const unrelated = (s: string): string =>
      s
        .replace(BODY.do, '每次提交只包含一个逻辑变更,提交说明用一句话写清楚改了什么。')
        .replace(BODY.why, '混在一起的提交无法单独回退,评审者也很难判断每处改动的意图。')
        .replace(BODY.verify, '抽查最近的提交,每个提交的文件清单都能被说明里的那一句话解释。');
    expect(await blacklistedFor(unrelated, cap, item)).toBe(false);
  });

  it('对照臂:显式传未冻结 algo → 能力非 ready,只做精确匹配,扩写候选不被拦(冻结位才是开关)', async () => {
    const item = await vetoedItem();
    const cap = unfrozenCapability();
    expect(await blacklistedFor((s) => s.replace(BODY.do, `${BODY.do}${EXTRA}`), cap, item)).toBe(
      false,
    );
    // 精确匹配照旧:同 fp_hmac 的候选在任何能力下都被拦
    const w = makeWorld();
    const exact = { ...item, fp_hmac: w.rec.fp_hmac };
    expect(await blacklistedFor((s) => s, cap, exact)).toBe(true);
  });
});

describe('翻真:能力表 / 契约集合 / 相位常量', () => {
  it('near_fp_producer 在生产能力表与契约生产集合里为真;相位提升的能力缺口为空', () => {
    expect(PRODUCTION_CAPABILITY_TABLE.near_fp_producer).toBe(true);
    expect(RSI_PRODUCTION_WIRED_CAPS.has('near_fp_producer')).toBe(true);
    expect(missingPhaseCaps(1)).toEqual([]);
  });

  it('相位常量:RSI_AUTO_PHASE = 1(V1a 提相位 PR;能力闸不再拦,缺口为空见上一条)', () => {
    expect(RSI_AUTO_PHASE).toBe(1);
  });

  it('装配形状:FactsProvider 的 near 不带 threshold 覆写;makeNearSourceFor 的调用不传 algo(读真源码)', () => {
    const growth = readTextSync(path.join(ROOT, 'src/rsi/assemble-growth.ts'));
    const nears = callArgs(growth, 'near: {');
    expect(nears.length, 'assemble-growth.ts 应恰有一处 near: {...} 装配').toBe(1);
    expect(nears[0] ?? '').toContain('capability');
    expect(nears[0] ?? '').toContain('hasher');
    expect(nears[0] ?? '').not.toMatch(/threshold/);
    for (const f of ['src/rsi/assemble-write.ts', 'src/rsi/assemble-personal.ts']) {
      const blocks = callArgs(readTextSync(path.join(ROOT, f)), 'makeNearSourceFor(');
      expect(blocks.length, `${f} 应恰有一处 makeNearSourceFor 调用`).toBe(1);
      expect(blocks[0] ?? '', f).not.toMatch(/\balgo\b/);
    }
    // 负例:检测器本身能报出违规写法(括号配平取实参,嵌套花括号不截断)
    expect(
      callArgs('x({ near: { capability: c, f: () => { g }, threshold: 0.9 } })', 'near: {')[0],
    ).toMatch(/threshold/);
    expect(
      callArgs(
        'x(makeNearSourceFor({ a: () => { b }, algo: FROZEN }), y)',
        'makeNearSourceFor(',
      )[0],
    ).toMatch(/\balgo\b/);
  });

  it('装配形状检测器跳过注释、字符串、模板与正则里的括号和同名文本', () => {
    for (const src of [
      "f({ a: ')', algo: X })",
      'f({ a, // )\n algo: X })',
      'f({ a, /* }) */ algo: X })',
      'f({ a: `)${g(")")}`, algo: X })',
      'f({ a: /\\)/, algo: X })',
    ]) {
      expect(callArgs(src, 'f('), src).toEqual([src.slice(2, -1)]);
    }
    const mentioned = "// f(1)\nconst s = 'f(2)'; /* f(3) */ f(4)";
    expect(callArgs(mentioned, 'f(')).toEqual(['4']);
  });
});
