/**
 * D3c 架构门:
 *  ① `user_veto_port_sole_caller_is_effects_adapter`(B2-4 前提落地,W0-35第 3 条):`src/rsi/**` 里 `.veto(...)` 的调用者 ⊆ `effects-adapter.ts`(AST;正向对照:虚拟文件违规时扫描器必须报出);
 *  ② 惰性:本块新增的工厂文件**不在任何生产入口闭包里**(含装配根 `assemble-write` / `assemble-personal` / `assemble-worker` / `worker-entry`;两种口径)——接线归 D3d,届时在此登记;
 *  ③ `effects-adapter.ts` 的闭包(含类型)不含 `fp/` 与 `facts/`(适配器只依赖 `near-port.ts`);
 *  ④ 新工厂自身的运行时闭包不含增影响汇点(与 d1a 的 ③ 同口径),`near_draft_compute_not_in_production_closure`(语料工具不在闭包);
 *  ⑤ 本块不置真任何能力键:`PRODUCTION_CAPABILITY_TABLE` 为真的键恰为 `taint_scan` / `worker_safety_skeleton`(`near_fp_producer` 仍假,置真归 D3-nf)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readDir, readTextSync } from '../../../src/io/read-fs.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import { ROOT, closureOf } from '../closure-util.js';

vi.setConfig({ testTimeout: 120_000 });

const NEW_FILES = [
  'src/rsi/personal/fp/near-source.ts',
  'src/rsi/personal/facts/head-atom-reader.ts',
  'src/rsi/personal/facts/production-facts.ts',
  'src/rsi/personal/facts/taint-inputs-reader.ts',
  'src/rsi/store/marks-store.ts',
  'src/rsi/store/effects-ledger-reader.ts',
  'src/rsi/store/creation-audit-sink.ts',
];
const ENTRIES = [
  'cli.ts',
  'src/cli.ts',
  'src/commands/rsi.ts',
  'src/rsi/poke.ts',
  'src/rsi/hint.ts',
  'src/rsi/worker.ts',
  'src/rsi/auto/commands.ts',
  'src/rsi/auto/entry.ts',
  'src/rsi/auto/deps-write.ts',
  'src/rsi/personal/candidate-step.ts',
  // 装配根:D3c 不碰,所以工厂也不该在它们的闭包里(D3d 接线时在此登记)
  'src/rsi/assemble-write.ts',
  'src/rsi/assemble-personal.ts',
  'src/rsi/assemble-worker.ts',
  'src/rsi/worker-entry.ts',
].filter((f) => existsSync(path.join(ROOT, f)));
const GROWTH_SINKS = [
  'src/rsi/canary/canary-writer.ts',
  'src/rsi/canary/admission-write.ts',
  'src/rsi/personal/candidate-apply.ts',
  'src/rsi/personal/candidate-step.ts',
  'src/rsi/personal/commit.ts',
  'src/rsi/personal/commit-journal.ts',
];

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walk(p, out);
    else if (e.isFile && p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * 文件里所有对端口 `veto` 的调用,三种形态:属性访问 `x.veto(...)`、元素访问 `x['veto'](...)`(含无替换模板字面量)、
 * 解构取出后的 `const { veto } = x` / `{ veto: v }` 再调 `veto(...)` / `v(...)`。
 */
function vetoCalls(file: string, src: string): number {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const destructured = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const key = node.propertyName ?? node.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === 'veto')
        destructured.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const c = node.expression;
      if (ts.isPropertyAccessExpression(c) && c.name.text === 'veto') n++;
      else if (
        ts.isElementAccessExpression(c) &&
        (ts.isStringLiteral(c.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(c.argumentExpression)) &&
        c.argumentExpression.text === 'veto'
      )
        n++;
      else if (ts.isIdentifier(c) && destructured.has(c.text)) n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}
const CALLERS_ALLOWED = ['src/rsi/personal/effects-adapter.ts'];
const offenders = (files: Record<string, string>): string[] =>
  Object.entries(files)
    .filter(([rel, src]) => !CALLERS_ALLOWED.includes(rel) && vetoCalls(rel, src) > 0)
    .map(([rel]) => rel);

describe('D3c 架构门', () => {
  it('user_veto_port_sole_caller_is_effects_adapter:src/rsi/** 里 .veto( 的调用者只有 effects-adapter.ts;适配器自身确有调用(自检);正向对照:别处调用被报出', async () => {
    const files: Record<string, string> = {};
    for (const f of await walk(path.join(ROOT, 'src'))) {
      files[path.relative(ROOT, f).split(path.sep).join('/')] = readTextSync(f);
    }
    expect(Object.keys(files).length).toBeGreaterThan(300);
    expect(
      vetoCalls('a.ts', files['src/rsi/personal/effects-adapter.ts'] as string),
    ).toBeGreaterThan(0);
    expect(offenders(files)).toEqual([]);
    expect(
      offenders({
        'src/rsi/auto/write/evil.ts': 'export const f = (p: { veto(): void }) => p.veto();',
        'src/rsi/personal/effects-adapter.ts': 'x.veto(1)',
      }),
    ).toEqual(['src/rsi/auto/write/evil.ts']);
    // 各调用形态的阳性对照(每种单独被报出;无关的同名标识符不误报)
    const evil = (code: string): string[] => offenders({ 'src/rsi/auto/write/evil.ts': code });
    for (const code of [
      'export const f = (p: P) => p.veto(1);',
      "export const f = (p: P) => p['veto'](1);",
      'export const f = (p: P) => p[`veto`](1);',
      'export const f = (p: P) => { const { veto } = p; return veto(1); };',
      'export const f = (p: P) => { const { veto: v } = p; return v(1); };',
      'export const f = ({ veto }: P) => veto(1);',
      "export const f = (p: P) => { const { 'veto': v } = p; return v(1); };",
    ])
      expect(evil(code), code).toEqual(['src/rsi/auto/write/evil.ts']);
    for (const code of [
      'export const veto = (x: number) => x; export const g = veto(1);',
      "export const f = (p: P, k: string) => p[k](1) + p['lift'](1);",
      'export const f = (p: P) => { const { lift } = p; return lift(1); };',
    ])
      expect(evil(code), code).toEqual([]);
  });

  it('惰性:新工厂文件存在(自检);不在任何生产入口 / 装配根的闭包里(运行时与含类型两种口径);无非字面量 import', () => {
    for (const f of NEW_FILES) expect(existsSync(path.join(ROOT, f)), f).toBe(true);
    expect(ENTRIES.length).toBeGreaterThanOrEqual(12);
    for (const includeTypes of [false, true]) {
      const c = closureOf(ENTRIES, { includeTypes });
      expect(c.files.size).toBeGreaterThan(50);
      expect(
        NEW_FILES.filter((f) => c.files.has(f)),
        `includeTypes=${includeTypes}`,
      ).toEqual([]);
      expect(c.unresolved).toEqual([]);
    }
  });

  it('正向对照:虚拟入口 import 新工厂时,闭包含它们(检查有效)', () => {
    const c = closureOf(['src/rsi/inert-probe.ts'], {
      virtual: {
        'src/rsi/inert-probe.ts':
          "import { makeMarksStore } from './store/marks-store.js';\nimport { makeNearFpSource } from './personal/fp/near-source.js';\nexport const x = [makeMarksStore, makeNearFpSource];",
      },
    });
    expect(c.files.has('src/rsi/store/marks-store.ts')).toBe(true);
    expect(c.files.has('src/rsi/personal/fp/near-source.ts')).toBe(true);
  });

  it('effects-adapter.ts 的闭包(含类型)不含 fp/ 与 facts/:适配器只依赖 near-port.ts;near-port.ts 在闭包里(自检)', () => {
    const c = closureOf(['src/rsi/personal/effects-adapter.ts'], { includeTypes: true });
    expect([...c.files].filter((f) => /\/personal\/(fp|facts)\//.test(f))).toEqual([]);
    expect(c.files.has('src/rsi/personal/near-port.ts')).toBe(true);
  });

  it('新工厂自身的运行时闭包不含增影响汇点(提交 / 建仓 / canary 写者)与语料工具', () => {
    for (const f of NEW_FILES) {
      const c = closureOf([f], { includeTypes: false });
      expect(
        GROWTH_SINKS.filter((s) => c.files.has(s)),
        f,
      ).toEqual([]);
      expect(
        [...c.files].filter((x) => x.startsWith('test/') || x.includes('near-fp-corpus')),
        f,
      ).toEqual([]);
      expect(c.dynamic, f).toEqual([]);
    }
  });

  it('不置真任何能力键:生产能力表为真的键恰为 taint_scan / worker_safety_skeleton(near_fp_producer 仍假)', () => {
    expect(
      Object.entries(PRODUCTION_CAPABILITY_TABLE)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .sort(),
    ).toEqual(['taint_scan', 'worker_safety_skeleton']);
    expect(PRODUCTION_CAPABILITY_TABLE.near_fp_producer).toBe(false);
  });
});
