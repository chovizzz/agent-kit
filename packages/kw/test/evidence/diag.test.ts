import { describe, expect, it } from 'vitest';
import {
  approveAndConstruct,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { createAuthenticator } from '../../src/evidence/auth.js';
import { createEvidenceVerifier, diagKeys } from '../../src/evidence/verifier.js';
import { mkdirs } from '../../src/fs/util.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import type { CandidateSource, SupportJudge, Verdict } from '../../src/ports/types.js';
import { createScanner } from '../../src/scan/scanner.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';
import { buildPipe } from '../helpers/pipe.js';
import type { World } from '../helpers/world.js';

const docs = (w: World): void => {
  w.addSource('docs', '/c/docs', { authority: 90 });
  w.mem.writeFile('/c/docs/a.md', '# Alpha\n状态:即日起启用。\n');
};

/** 给定字段判为给定结论,其余请求字段 supported;可额外塞入请求之外的键(模型输出不可信)。 */
const judgeOf = (
  bad: Readonly<Record<string, Verdict>>,
  extra: Readonly<Record<string, string>> = {},
): SupportJudge => ({
  judge: (req) =>
    Promise.resolve({
      kind: 'ok',
      verdicts: {
        ...Object.fromEntries(Object.keys(req.fields).map((k) => [k, bad[k] ?? 'supported'])),
        ...extra,
      },
    }),
});

const diagOf = async (judge: SupportJudge, over: Record<string, unknown> = {}) => {
  const p = await buildPipe(docs, { judge });
  const o = await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用', ...over });
  return o.kind === 'gap' ? (o.diag ?? []) : `not-a-gap:${o.kind}`;
};

describe('语义丢弃诊断:原因 × 字段名(§23)', () => {
  it('实体 / 属性类:原因一键,加每个未获支持字段一键', async () => {
    expect(await diagOf(judgeOf({ entity: 'unsupported', value: 'partial' }))).toEqual([
      'semantic_unsupported.entity_or_attribute',
      'semantic_unsupported.entity_or_attribute.entity',
      'semantic_unsupported.entity_or_attribute.value',
    ]);
    expect(await diagOf(judgeOf({ attribute: 'partial' }))).toEqual([
      'semantic_unsupported.entity_or_attribute',
      'semantic_unsupported.entity_or_attribute.attribute',
    ]);
  });

  it('陈述 / 值类;同时记下没过的日期等降级字段;没请求的字段不计', async () => {
    expect(
      await diagOf(judgeOf({ statement: 'partial', effective_date: 'unsupported' }), {
        effective_date: '2026-01-05',
      }),
    ).toEqual([
      'semantic_unsupported.statement_or_value',
      'semantic_unsupported.statement_or_value.statement',
      'semantic_unsupported.statement_or_value.effective_date',
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['effective', { effective_claimed: true }],
    ['scope', { scope: 'eu' }],
    ['supersedes_target', { supersedes: { target_value: '即日起', quote: '即日起启用' } }],
  ])('正向:请求过的 %s 未获支持 -> 记它自己的子键', async (field, over) => {
    expect(await diagOf(judgeOf({ value: 'unsupported', [field]: 'unsupported' }), over)).toEqual([
      'semantic_unsupported.statement_or_value',
      'semantic_unsupported.statement_or_value.value',
      `semantic_unsupported.statement_or_value.${field}`,
    ]);
  });

  it('判定器多给的键不进计数,与对象自带属性同名的键也一样', async () => {
    // `constructor` / `toString` 在请求字段对象上按原型可读到,只靠「请求过没有」挡不住
    const extra = { constructor: 'unsupported', toString: 'unsupported', 'zq-key': 'unsupported' };
    expect(await diagOf(judgeOf({ entity: 'unsupported' }, extra))).toEqual([
      'semantic_unsupported.entity_or_attribute',
      'semantic_unsupported.entity_or_attribute.entity',
    ]);
  });

  it('负例:只有降级字段没过 -> 照常签发,无诊断计数', async () => {
    expect(
      await diagOf(judgeOf({ effective_date: 'unsupported' }), { effective_date: '2026-01-05' }),
    ).toBe('not-a-gap:issued');
  });

  it('认不出的原因串不进计数键,只记固定的 unclassified', () => {
    expect(diagKeys('zq-canary-reason', ['value'])).toEqual([
      'semantic_unsupported.unclassified',
      'semantic_unsupported.unclassified.value',
    ]);
    expect(diagKeys(undefined, [])).toEqual(['semantic_unsupported.unclassified']);
  });

  it('端到端:计数进构建摘要与 gaps.md;候选与判定文本不进任何产物', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    const approved = await approveAndConstruct(cfg, e.host);
    const guard = guardOf(cfg, e.host);
    await guard.createPrivateDir(cfg.paths.data_dir);
    await guard.createPrivateDir(cfg.storage.local.root);
    await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
    const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
    const { deps } = wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`, {
      source: sourceReaderOf(e.host, false),
      outbound: { scan: () => [] },
      provenance: null,
      attempt: null,
    });
    const canaries = [
      'zq-canary-value',
      'zq-canary-statement',
      'zq-canary-scope',
      'zq-canary-verdict-key',
    ] as const;
    const quotes: string[] = [];
    const real = deps.extractor;
    const extractor: CandidateSource = {
      extract: async (chunk) => {
        const r = await real.extract(chunk);
        if (r.kind !== 'ok') return r;
        return {
          kind: 'ok',
          candidates: r.candidates.map((c) => {
            quotes.push(c.quote);
            return { ...c, value: canaries[0], statement: canaries[1], scope: canaries[2] };
          }),
        };
      },
    };
    const verifier = createEvidenceVerifier({
      cfg,
      judge: judgeOf({ entity: 'unsupported', value: 'partial' }, { [canaries[3]]: 'unsupported' }),
      auth: createAuthenticator(),
      scanner: createScanner(cfg.egress.scan),
    });
    const s = await runBuild({ ...deps, extractor, verifier }, {});

    // MUTATION-ANCHOR: M-EXT3-DIAG-E2E(子计数没接进缺口统计 -> 本断言红)
    const n = s.gaps['semantic_unsupported'] ?? 0;
    expect(n).toBeGreaterThan(0);
    expect(
      Object.fromEntries(Object.entries(s.gaps).filter(([k]) => k.startsWith('semantic_'))),
    ).toEqual({
      semantic_unsupported: n,
      'semantic_unsupported.entity_or_attribute': n,
      'semantic_unsupported.entity_or_attribute.entity': n,
      'semantic_unsupported.entity_or_attribute.value': n,
    });

    const textOf = (p: string): string => Buffer.from(e.mem.readBytes(p)).toString('utf8');
    const all = e.mem
      .walk('/')
      .filter((x) => !x.endsWith('/'))
      .map((x) => `/${x}`);
    const products = all.filter(
      (p) =>
        p.startsWith(`${cfg.paths.data_dir}/logs/`) ||
        p.startsWith(`${cfg.storage.local.root}/releases/`),
    );
    // 四条交付路径都要有精确的键与计数:摘要(上面)、gaps.md、构建日志、kw status
    const keys = [
      'semantic_unsupported.entity_or_attribute',
      'semantic_unsupported.entity_or_attribute.entity',
      'semantic_unsupported.entity_or_attribute.value',
    ];
    const gapsPage = products.find((p) => p.endsWith('/gaps.md'));
    expect(gapsPage).toBeDefined();
    // 行尾紧跟计数:子键不带块 id(gaps.md 对 `_` 做了转义,先去反斜线)
    const gapLines = textOf(gapsPage as string)
      .replace(/\\/g, '')
      .split('\n');
    for (const k of keys) expect(gapLines).toContain(`- ${k}: ${n}`);
    const end = products
      .filter((p) => p.startsWith(`${cfg.paths.data_dir}/logs/`))
      .flatMap((p) => textOf(p).split('\n'))
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((o) => o['ev'] === 'end' && o['release_id'] === s.release_id);
    for (const k of keys) expect(end?.[`gap_${k}`]).toBe(n);
    const st = await e.run(['status', '--config', CONFIG, '--json']);
    expect(st.code).toBe(0);
    const shown = (JSON.parse(st.out) as { gaps: Record<string, number> }).gaps;
    for (const k of keys) expect(shown[k]).toBe(n);
    for (const bad of canaries) {
      expect(JSON.stringify(s), bad).not.toContain(bad);
      for (const p of all) expect(textOf(p).includes(bad), `${p}:${bad}`).toBe(false);
    }
    expect(quotes.length).toBeGreaterThan(0);
    for (const q of quotes) {
      expect(JSON.stringify(s)).not.toContain(q);
      for (const p of products) expect(textOf(p).includes(q), p).toBe(false);
    }
  });
});
