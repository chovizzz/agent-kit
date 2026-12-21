import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EntityTypeCfg, ValidatedConfig } from '../../src/config/types.js';
import {
  CANDIDATES_PER_CHUNK_MAX,
  EXTRACT_PROMPT_VERSION,
  createModelCandidateSource,
  extractPromptCfgOf,
  extractSystemOf,
  extractUser,
  parseCandidates,
} from '../../src/model/extract.js';
import type { ExtractPromptCfg, ExtractStats } from '../../src/model/extract.js';
import { estimateBuild } from '../../src/pipeline/estimate.js';
import type { ModelPipeline } from '../../src/ports/model.js';
import type { Chunk } from '../../src/ports/types.js';
import type { SourceReader } from '../../src/source/reader.js';
import { MemFs } from '../helpers/mem-fs.js';

const et = (pattern: string, attributes: string[]): EntityTypeCfg => ({
  label: 'L',
  key: { pattern, normalize: 'none' },
  attributes,
});

const CFG: ExtractPromptCfg = {
  entity_types: {
    widget: et('^w-[0-9]+$', ['color', 'weight']),
    gadget: et('^[a-z]+$', ['owner']),
  },
  statement_types: ['status', 'decision', 'reason', 'pitfall', 'location'],
};

const stats = (): ExtractStats => ({
  denied: [],
  model_declared_span_ignored: 0,
  candidates_truncated: 0,
});
const cand = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  quote: 'Alpha is blue.',
  statement_type: 'status',
  entity_type: 'widget',
  entity_key: 'w-1',
  attribute: 'color',
  value: 'blue',
  statement: 'Alpha is blue.',
  ...o,
});
const wrap = (...c: unknown[]): string => JSON.stringify({ candidates: c });
const parse = (text: string) => parseCandidates(text, 'c-1', stats());

describe('抽取提示词按配置生成:确定性与包含性', () => {
  it('同一配置 -> 逐字节相同;与对象键插入顺序无关', () => {
    const a = extractSystemOf(CFG);
    expect(extractSystemOf({ ...CFG })).toBe(a);
    const reordered: ExtractPromptCfg = {
      entity_types: { gadget: CFG.entity_types['gadget']!, widget: CFG.entity_types['widget']! },
      statement_types: [...CFG.statement_types].reverse(),
    };
    expect(extractSystemOf(reordered)).toBe(a);
  });

  // MUTATION-ANCHOR: M-EXT2-PROMPT-ENTITY-TABLE(提示词不列举实体表 / 属性 / 键模式 -> 包含性用例红)
  it('配置里每个实体类型 / 属性 / 键模式 / statement_type 都出现', () => {
    const s = extractSystemOf(CFG);
    for (const [name, v] of Object.entries(CFG.entity_types)) {
      expect(s).toContain(JSON.stringify(name));
      for (const a of v.attributes) expect(s).toContain(JSON.stringify(a));
      expect(s).toContain(JSON.stringify(v.key.pattern));
    }
    for (const t of CFG.statement_types) expect(s).toContain(`- ${t}: `);
  });

  it('不含配置外的类型 / 属性 / 枚举值', () => {
    const only: ExtractPromptCfg = {
      entity_types: { widget: et('^w-[0-9]+$', ['color']) },
      statement_types: ['status', 'decision'],
    };
    const s = extractSystemOf(only);
    expect(s).not.toContain('gadget');
    expect(s).not.toContain('"weight"');
    expect(s).not.toContain('"owner"');
    for (const t of ['reason', 'pitfall', 'location']) expect(s).not.toContain(`- ${t}: `);
  });

  it('规格要点:JSON-only、必填字段全是字符串、可选字段省略不写 null、markdown / text 不给 field、候选数上限、空结果', () => {
    const s = extractSystemOf(CFG);
    expect(s).toContain('no code fences');
    expect(s).toContain('EVERY required field is a JSON string');
    for (const f of [
      'quote',
      'statement_type',
      'entity_type',
      'entity_key',
      'attribute',
      'value',
      'statement',
    ])
      expect(s).toContain(`- ${f}: `);
    expect(s).toContain('OMIT it. Never write null');
    for (const f of ['scope', 'effective_claimed', 'effective_date', 'supersedes'])
      expect(s).toContain(`- ${f}: `);
    expect(s).toContain('YYYY-MM-DD');
    expect(s).toContain('For markdown and text blocks, never give a field');
    expect(s).toContain(`at most ${CANDIDATES_PER_CHUNK_MAX} candidates`);
    expect(s).toContain('{"candidates":[]}');
    expect(s).toContain('Do not declare paths, hashes or byte ranges');
  });

  it('不含语料内容:只有配置里的名字(换块文本不改变提示词,提示词里没有用户块头)', () => {
    const s = extractSystemOf(CFG);
    expect(s).not.toContain('chunk_id:');
    expect(EXTRACT_PROMPT_VERSION).toBe('kw-extract-2');
  });

  it('属性:任意合法配置 -> 确定且包含全部名字', () => {
    const name = fc.stringMatching(/^[a-z][a-z0-9_]{0,10}$/);
    const arb = fc.dictionary(
      name,
      fc.record({ attrs: fc.uniqueArray(name, { minLength: 1, maxLength: 4 }) }),
      {
        minKeys: 1,
        maxKeys: 4,
      },
    );
    const out = fc.check(
      fc.property(arb, (d) => {
        const cfg: ExtractPromptCfg = {
          entity_types: Object.fromEntries(
            Object.entries(d).map(([k, v]) => [k, et('^[a-z]+$', v.attrs)]),
          ),
          statement_types: ['status', 'location'],
        };
        const s = extractSystemOf(cfg);
        if (extractSystemOf(structuredClone(cfg)) !== s) return false;
        return Object.entries(cfg.entity_types).every(
          ([k, v]) =>
            s.includes(JSON.stringify(k)) &&
            v.attributes.every((a) => s.includes(JSON.stringify(a))),
        );
      }),
      { numRuns: 100 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

describe('估算上界与真实调用同源(逐字节)', () => {
  it('估算里每次抽取调用的 system 与真实抽取请求的 system 逐字节相同', async () => {
    const cfg = {
      paths: { data_dir: '/data' },
      project: { entity_types: CFG.entity_types },
      egress: { statement_types: CFG.statement_types },
      model: {
        params: { max_output_tokens: 256 },
        budget: {
          call_max_tokens: 1_000_000,
          build_max_tokens: 10_000_000,
          daily_max_tokens: 10_000_000,
          timezone: 'UTC',
          unit: 'tokens',
        },
      },
    } as unknown as ValidatedConfig;
    const bytes = new TextEncoder().encode('# T\nAlpha is blue.\n');
    const source = {
      freeze: () =>
        Promise.resolve({
          manifest: {
            snapshot_id: 's-1',
            sources: [{ id: 'docs', format: 'markdown' }],
            files: [
              {
                path: 'docs/a.md',
                source_id: 'docs',
                frozen_sha256: 'a'.repeat(64),
                format: 'markdown',
              },
            ],
          },
          readVerified: () => Promise.resolve(bytes),
        }),
    } as unknown as SourceReader;
    const seen: string[] = [];
    const est = await estimateBuild({
      cfg,
      fs: new MemFs(1000),
      clock: { now: () => new Date('2026-06-01T00:00:00Z') },
      source,
      adapter: {
        inputUpperBound: (r) => {
          if (r.user.startsWith('chunk_id:')) seen.push(r.system);
          return r.system.length + r.user.length;
        },
      },
      curate: false,
    });
    expect(est.chunks).toBeGreaterThan(0);
    expect(seen.length).toBe(est.calls.extract);

    const sent: string[] = [];
    const pipeline: ModelPipeline = {
      call: (req) => {
        if ('system' in req) sent.push(req.system);
        return Promise.resolve({
          kind: 'ok',
          text: '{"candidates":[]}',
          usage: { kind: 'unknown' },
        } as never);
      },
    };
    const chunk = {
      chunk_id: 'c-1',
      file: 'docs/a.md',
      format: 'markdown',
      text: 'x',
    } as unknown as Chunk;
    await createModelCandidateSource({
      system: extractSystemOf(extractPromptCfgOf(cfg)),
      pipeline,
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 256,
    }).extract(chunk);
    expect(sent).toHaveLength(1);
    expect(extractUser(chunk).length).toBeGreaterThan(0);
    for (const s of seen) expect(s).toBe(sent[0]);
  });
});

describe('parseCandidates:可选字段 null 视同缺省;必填与错型仍整块拒', () => {
  it('合成正例(按新提示词规格的输出)被接受,含全部可选字段', () => {
    const r = parse(
      wrap(
        cand({
          scope: 'prod',
          effective_claimed: true,
          effective_date: '2026-01-02',
          supersedes: { target_value: 'red', quote: 'Alpha was red.' },
        }),
        cand({ field: { kind: 'json', record_index: 0, pointer: '/color' } }),
      ),
    );
    expect(r).not.toBeNull();
    expect(r).toHaveLength(2);
    expect(r?.[0]?.scope).toBe('prod');
    expect(r?.[0]?.effective_claimed).toBe(true);
  });

  it('可选字段为 null -> 视同缺省(候选被接受,字段不出现)', () => {
    const r = parse(
      wrap(
        cand({
          scope: null,
          effective_claimed: null,
          effective_date: null,
          supersedes: null,
          field: null,
        }),
      ),
    );
    expect(r).not.toBeNull();
    const c = r?.[0];
    expect(c).toBeDefined();
    for (const k of ['scope', 'effective_claimed', 'effective_date', 'supersedes', 'field'])
      expect(c !== undefined && k in c).toBe(false);
  });

  it('supersedes.field 为 null -> 视同缺省', () => {
    const r = parse(wrap(cand({ supersedes: { target_value: 'a', quote: 'q', field: null } })));
    expect(r).not.toBeNull();
    expect(r?.[0]?.supersedes).toEqual({ target_value: 'a', quote: 'q' });
  });

  it.each([
    'quote',
    'statement_type',
    'entity_type',
    'entity_key',
    'attribute',
    'value',
    'statement',
  ])('必填 %s 为 null / 缺失 / 数字 / 对象 -> 整块拒(null 放宽没有扩大到必填)', (k) => {
    for (const bad of [null, undefined, 5, { a: 1 }, ['x'], true])
      expect(parse(wrap(cand({ [k]: bad })))).toBeNull();
  });

  it.each([
    ['scope 数字', { scope: 3 }],
    ['scope 对象', { scope: {} }],
    ['effective_claimed 字符串', { effective_claimed: 'true' }],
    ['effective_date 数字', { effective_date: 20260102 }],
    ['supersedes 字符串', { supersedes: 'x' }],
    ['supersedes.target_value null', { supersedes: { target_value: null, quote: 'q' } }],
    ['supersedes.quote null', { supersedes: { target_value: 'a', quote: null } }],
    ['field 字符串(诊断形状)', { field: '/color' }],
    ['field 数字', { field: 3 }],
    ['json field 负 record_index', { field: { kind: 'json', record_index: -1, pointer: '/a' } }],
    ['json field 小数 record_index', { field: { kind: 'json', record_index: 0.5, pointer: '/a' } }],
    ['csv field 负 column', { field: { kind: 'csv', record_index: 0, column: -1 } }],
    ['csv field 小数 column', { field: { kind: 'csv', record_index: 0, column: 1.5 } }],
    ['csv field 负 record_index', { field: { kind: 'csv', record_index: -2, column: 0 } }],
    ['supersedes.field 字符串', { supersedes: { target_value: 'a', quote: 'q', field: 'x' } }],
  ])('可选字段错型(%s)-> 整块拒', (_n, o) => {
    expect(parse(wrap(cand(o)))).toBeNull();
  });

  // MUTATION-ANCHOR 见 src/model/extract.ts: M-EXT2-STATEMENT-ENUM
  it('诊断形状的合成负例仍被拒:自编 statement_type / value 为对象或数字', () => {
    for (const st of ['constraint', 'requirement', 'definition', 'metadata', ''])
      expect(parse(wrap(cand({ statement_type: st })))).toBeNull();
    expect(parse(wrap(cand({ value: { amount: 3 } })))).toBeNull();
    expect(parse(wrap(cand({ value: 3 })))).toBeNull();
    expect(parse(wrap(cand({ value: true })))).toBeNull();
  });

  it('一好一坏仍整体拒', () => {
    expect(parse(wrap(cand(), cand({ scope: null, value: null })))).toBeNull();
  });

  it('属性:可选字段随机置 null / 省略 -> 总是被接受且结果无这些键', () => {
    const optKeys = ['scope', 'effective_claimed', 'effective_date', 'supersedes', 'field'];
    const out = fc.check(
      fc.property(fc.subarray(optKeys), fc.subarray(optKeys), (nulls, omitted) => {
        const o: Record<string, unknown> = {};
        for (const k of nulls) if (!omitted.includes(k)) o[k] = null;
        const r = parse(wrap(cand(o)));
        if (r === null || r.length !== 1) return false;
        const c = r[0] as unknown as Record<string, unknown>;
        return optKeys.every((k) => !(k in c));
      }),
      { numRuns: 100 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});
