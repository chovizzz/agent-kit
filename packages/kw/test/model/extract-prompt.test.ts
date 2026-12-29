import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EntityTypeCfg, ValidatedConfig } from '../../src/config/types.js';
import {
  CANDIDATES_PER_CHUNK_MAX,
  EXTRACT_PROMPT_VERSION,
  extractPromptCfgOf,
  extractSystemOf,
  extractUser,
  parseCandidates,
} from '../../src/model/extract.js';
import type { ExtractPromptCfg, ExtractStats } from '../../src/model/extract.js';
import { estimateBuild } from '../../src/pipeline/estimate.js';
import { approveAndConstruct, wirePipeline } from '../../src/cli/compose.js';
import type { HttpTransport, WireRequest } from '../../src/ports/http.js';
import type { Chunk } from '../../src/ports/types.js';
import type { SourceReader } from '../../src/source/reader.js';
import { cliEnv } from '../helpers/cli-env.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import { installSeams, realCfg } from '../helpers/real-compose-env.js';
import { MemFs } from '../helpers/mem-fs.js';
import { MAX_QUOTE_CHARS, MIN_QUOTE_CHARS } from '../../src/evidence/bind.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { CONFIG } from '../helpers/cli-env.js';
import { jsonBytes } from '../../src/util/hash.js';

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

/** 解析提示词里嵌入的实体表(每行一个实体类型;名字 / 属性 / 键模式都是 JSON 字符串)。 */
const ENTITY_LINE =
  /^- entity_type ("(?:[^"\\]|\\.)*"): attributes ((?:"(?:[^"\\]|\\.)*"(?:, )?)+); entity_key must match the regular expression ("(?:[^"\\]|\\.)*")$/;
type EntityRow = { attributes: string[]; pattern: string };
const entityTableOf = (system: string): Record<string, EntityRow> => {
  const out: Record<string, EntityRow> = {};
  for (const line of system.split('\n')) {
    const m = ENTITY_LINE.exec(line);
    if (m === null) continue;
    const name = JSON.parse(m[1] as string) as string;
    if (Object.hasOwn(out, name)) throw new Error(`duplicate entity row: ${name}`);
    out[name] = {
      attributes: JSON.parse(`[${m[2] as string}]`) as string[],
      pattern: JSON.parse(m[3] as string) as string,
    };
  }
  return out;
};
const expectedTableOf = (c: ExtractPromptCfg): Record<string, EntityRow> =>
  Object.fromEntries(
    Object.entries(c.entity_types).map(([k, v]) => [
      k,
      { attributes: [...new Set(v.attributes)].sort(), pattern: v.key.pattern },
    ]),
  );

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

  // MUTATION-ANCHOR: M-EXT2-PROMPT-ENTITY-ATTRIBUTION(提示词把属性 / 键模式挂到别的实体类型下 -> 归属用例红)
  it('嵌入的实体表按实体逐个解析:每个实体的属性集与键模式都归属于它自己', () => {
    const table = entityTableOf(extractSystemOf(CFG));
    expect(table).toEqual(expectedTableOf(CFG));
    expect(table['widget']).toEqual({ attributes: ['color', 'weight'], pattern: '^w-[0-9]+$' });
    expect(table['gadget']).toEqual({ attributes: ['owner'], pattern: '^[a-z]+$' });
  });

  it('负例:两个实体互换属性 / 键模式 -> 解析出的实体表与原配置期望不等(归属断言能区分)', () => {
    const w = CFG.entity_types['widget']!;
    const g = CFG.entity_types['gadget']!;
    const swappedAttrs: ExtractPromptCfg = {
      ...CFG,
      entity_types: {
        widget: { ...w, attributes: g.attributes },
        gadget: { ...g, attributes: w.attributes },
      },
    };
    expect(entityTableOf(extractSystemOf(swappedAttrs))).not.toEqual(expectedTableOf(CFG));
    expect(entityTableOf(extractSystemOf(swappedAttrs))).toEqual(expectedTableOf(swappedAttrs));
    const swappedPatterns: ExtractPromptCfg = {
      ...CFG,
      entity_types: {
        widget: { ...w, key: g.key },
        gadget: { ...g, key: w.key },
      },
    };
    expect(entityTableOf(extractSystemOf(swappedPatterns))).not.toEqual(expectedTableOf(CFG));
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
    // 数字位置的文案与解析口径(非负安全整数)一致
    expect(s).toContain('"record_index":<non-negative integer>,"pointer"');
    expect(s).toContain('"record_index":<non-negative integer>,"column":<non-negative integer>');
    expect(s).not.toMatch(/<integer>/);
    expect(s).toContain(`at most ${CANDIDATES_PER_CHUNK_MAX} candidates`);
    expect(s).toContain('{"candidates":[]}');
    expect(s).toContain('Do not declare paths, hashes or byte ranges');
  });

  it('不含语料内容:只有配置里的名字(换块文本不改变提示词,提示词里没有用户块头)', () => {
    const s = extractSystemOf(CFG);
    expect(s).not.toContain('chunk_id:');
    expect(EXTRACT_PROMPT_VERSION).toBe('kw-extract-3');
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
        // 键序 / 属性序置换后不变,且实体表归属逐实体成立
        const shuffled: ExtractPromptCfg = {
          ...cfg,
          entity_types: Object.fromEntries(
            Object.entries(cfg.entity_types)
              .reverse()
              .map(([k, v]) => [k, { ...v, attributes: [...v.attributes].reverse() }]),
          ),
        };
        if (extractSystemOf(shuffled) !== s) return false;
        const got = entityTableOf(s);
        const want = expectedTableOf(cfg);
        if (Object.keys(got).length !== Object.keys(want).length) return false;
        if (!Object.keys(want).every((k) => JSON.stringify(got[k]) === JSON.stringify(want[k])))
          return false;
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

describe('估算上界与真实调用同源(逐字节;真实请求经生产组合根发出)', () => {
  // MUTATION-ANCHOR: M-EXT2-COMPOSE-SYSTEM-PASSTHROUGH(组合根把别的 system 交给抽取器 / 改回常量 -> 网关收到的 system 与估算侧不等)
  it('估算里每次抽取调用的 system 与 wirePipeline 装配出的抽取器真正发给网关的 system 逐字节相同', async () => {
    const cli = cliEnv();
    const counts = { transports: 0, factories: 0 };
    const posted: WireRequest[] = [];
    const v = VENDORS.gateway;
    const transport: HttpTransport = {
      post: (_endpoint, req) => {
        posted.push(req);
        const text = JSON.stringify({ candidates: [] });
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify(v.ok(text, v.usage(7, 3)))),
        });
      },
    };
    installSeams(cli, 'gateway', counts, transport);
    const endpoint = 'https://gw.example.test';
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: endpoint, KW_TEST_API_KEY: KEY };
    const base = await realCfg(cli, 'gateway', endpoint);
    const cfg: ValidatedConfig = {
      ...base,
      project: { ...base.project, entity_types: CFG.entity_types },
      egress: {
        ...base.egress,
        statement_types: [...CFG.statement_types] as typeof base.egress.statement_types,
      },
      model: {
        ...base.model,
        budget: {
          ...base.model.budget,
          call_max_tokens: 10 ** 6,
          build_max_tokens: 10 ** 7,
          daily_max_tokens: 10 ** 8,
        },
      },
    };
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
    expect(est.calls.extract).toBeGreaterThan(0);
    expect(seen.length).toBe(est.calls.extract);

    // 真实一侧:生产组合根(approveAndConstruct + wirePipeline)装配的抽取器,经真适配器编码后由假网关捕获线上请求
    const approved = await approveAndConstruct(cfg, cli.host);
    cli.mem.mkdirp(`${cfg.paths.data_dir}/ledger`, 0o700);
    const { deps } = wirePipeline(cfg, cli.host, approved, 'b-1');
    const chunk = {
      chunk_id: 'c-1',
      source_block_id: 'sb',
      file: 'docs/a.md',
      file_sha256: 'f'.repeat(64),
      format: 'markdown',
      span: { start: 0, end: 1 },
      text: 'Alpha is blue.',
      context: {},
      blocks: [],
    } as unknown as Chunk;
    const r = await deps.extractor.extract(chunk);
    expect(r.kind).toBe('ok');
    expect(posted).toHaveLength(1);
    const wire = JSON.parse(posted[0]?.body ?? '{}') as {
      messages: Array<{ role: string; content: string }>;
    };
    const sys = wire.messages.filter((m) => m.role === 'system');
    expect(sys).toHaveLength(1);
    const sent = sys[0]?.content ?? '';
    // 配置视图本身独立钉住(不让估算侧与发送侧同错时自证)
    expect(extractPromptCfgOf(cfg)).toEqual(CFG);
    expect(sent).toBe(extractSystemOf(CFG));
    expect(sent).toContain('"widget"');
    expect(extractUser(chunk).length).toBeGreaterThan(0);
    for (const x of seen) expect(x).toBe(sent);
  });
});

describe('kw-extract-3:防自拟内容的规则与版本钉(§23)', () => {
  const line = (head: string): string => {
    const hit = EXTRACT_SYSTEM.split('\n').filter((l) => l.startsWith(head));
    expect(hit).toHaveLength(1);
    return hit[0] as string;
  };

  // MUTATION-ANCHOR: M-EXT3-PROMPT-PIN(改提示词文本而不起新版本号 -> 全文钉红)
  it('版本与全文逐字钉住:改文本必须同时改版本号与本样本', () => {
    expect(EXTRACT_PROMPT_VERSION).toBe('kw-extract-3');
    expect(EXTRACT_SYSTEM).toBe(
      [
        'kw extract v3. Read the block and return a single JSON object and nothing else: no prose, no markdown, no code fences.',
        'Shape: {"candidates":[...]}. If the block has nothing to extract, return {"candidates":[]}.',
        'Return at most 8 candidates per block; keep the most important ones.',
        'Every candidate is an object with these required fields, and EVERY required field is a JSON string (never a number, object, array, boolean or null):',
        '- quote: text copied verbatim from the block, character for character, occurring exactly once in the block (for json and csv record blocks, exactly once in its record value), and from 4 to 1000 characters long. It is one contiguous passage: never join separate pieces and never add an ellipsis. In markdown and text blocks, choose a passage that contains both the name of the entity and the value whenever the length limit allows. In json and csv record blocks, the quote is taken from inside the one record value that field names. The block shows a backslash, a carriage return and a line feed inside a value as the two-character sequences \\\\, \\r and \\n: in quote and value, write the original character instead.',
        '- statement_type: exactly one of the values listed below.',
        '- entity_type: exactly one of the entity types listed below.',
        '- entity_key: the key of the entity, following the key rule of its entity type. The block is the text below the "---" line; the lines above it are a request header and are not part of the block. Never take the key from a header line, a file name or a source identifier. In markdown and text blocks, form the key from a name that the block itself writes, changed only as far as the key rule requires, and never guess it; if the block does not name the entity, do not return a candidate for that fact. In json and csv record blocks, the entity is the record that field names: form the key from the values of that record, changed only as far as the key rule requires; if no value of the record fits the key rule, copy the value that identifies the record exactly as it is written there, and never invent one.',
        '- attribute: exactly one of the attributes listed for that entity type.',
        '- value: the value of the attribute, as a plain string copied from the quote exactly as it is written there. Do not reword, translate, summarize or convert it: keep its units and number format.',
        '- statement: one short sentence that states the fact.',
        'Allowed statement_type values:',
        '- status: the current state of the entity (for example in use, planned, retired)',
        '- decision: a choice that was made about the entity',
        '- reason: why something is the way it is',
        '- pitfall: a known trap, caveat or failure mode',
        '- location: where the entity can be found or is kept',
        'Allowed entity types (use only these entity_type and attribute combinations):',
        '- entity_type "service": attributes "opens", "owner"; entity_key must match the regular expression "^[a-z][a-z0-9-]*$"',
        'Optional fields: include one only when you know it; otherwise OMIT it. Never write null for any field.',
        '- scope: string. A condition that limits where or when the value applies. Include it only when the block states that condition explicitly, in the words of the block.',
        '- effective_claimed: boolean (true or false, not a string). Set it to true only when the quote itself explicitly states that the value has taken effect or is now in effect. A description, plan, proposal or discussion of the value is not such a statement: omit the field then.',
        '- effective_date: string in the form YYYY-MM-DD. Include it only when the block explicitly states that the value takes effect on that date, with year, month and day all written. A meeting, document, update or file name date is not an effective date, and a missing part must not be filled in: omit the field then.',
        '- supersedes: object {"target_value": string, "quote": string} naming the older value this fact replaces and verbatim text showing it.',
        'The block header line "format:" tells the block kind. For markdown and text blocks, never give a field.',
        'For json and csv record blocks only, give field when the quote comes from a record value: {"kind":"json","record_index":<non-negative integer>,"pointer":"<JSON pointer string>"} or {"kind":"csv","record_index":<non-negative integer>,"column":<non-negative integer>}; the same shape is allowed inside supersedes as its own optional field.',
        'Do not declare paths, hashes or byte ranges.',
      ].join('\n'),
    );
  });

  it('实体键取正文写出的主体,不取请求头 / 文件名 / 来源标识;正文没写主体就不抽', () => {
    const l = line('- entity_key: ');
    expect(l).toContain(
      'In markdown and text blocks, form the key from a name that the block itself writes',
    );
    // 记录块另有自己的取键规则(键可由代码派生),不套用「没写主体就不抽」
    expect(l).toContain('In json and csv record blocks, the entity is the record that field names');
    // 代码能派生记录键时不看模型给的键是否合模式:不得因此漏抽或自拟
    expect(l).toContain(
      'if no value of the record fits the key rule, copy the value that identifies',
    );
    expect(l).toContain(
      'Never take the key from a header line, a file name or a source identifier',
    );
    expect(l).toContain('does not name the entity, do not return a candidate');
  });

  it('引文是一段连续原文,尽量同时含主体与值;长度上限与绑定闸同源', () => {
    const l = line('- quote: ');
    expect(l).toContain(`from ${MIN_QUOTE_CHARS} to ${MAX_QUOTE_CHARS} characters long`);
    expect(l).toContain('never join separate pieces and never add an ellipsis');
    expect(l).toContain('both the name of the entity and the value');
    expect(l).toContain('the quote is taken from inside the one record value that field names');
    expect(l).toContain('write the original character instead');
  });

  it('值照抄引文写法,不改写、不换算', () => {
    const l = line('- value: ');
    expect(l).toContain('copied from the quote exactly as it is written');
    expect(l).toContain('Do not reword, translate, summarize or convert it');
  });

  it('作用域、effective_claimed、effective_date 只在原文明写时给,否则省略', () => {
    expect(line('- scope: ')).toContain('only when the block states that condition explicitly');
    expect(line('- effective_claimed: ')).toContain(
      'only when the quote itself explicitly states that the value has taken effect',
    );
    expect(line('- effective_claimed: ')).toContain('omit the field then');
    expect(line('- effective_date: ')).toContain(
      'only when the block explicitly states that the value takes effect on that date',
    );
    expect(line('- effective_date: ')).toContain('a missing part must not be filled in');
  });

  it('系统提示词比 kw-extract-2 多 2101 个 JSON 字节;合成语料估算可执行并输出', async () => {
    // 2337 = 同一夹具配置下 kw-extract-2 系统提示词的 jsonBytes
    expect(jsonBytes(EXTRACT_SYSTEM) - 2337).toBe(2101);
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await e.run(['build', '--config', CONFIG, '--estimate', '--json']);
    expect(r.code).toBe(0);
    // 供交付记录:合成语料的估算输出
    console.log(`ESTIMATE-SYNTHETIC ${r.out.trim()}`);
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
    expect(r?.[0]?.effective_date).toBe('2026-01-02');
    expect(r?.[0]?.supersedes).toEqual({ target_value: 'red', quote: 'Alpha was red.' });
    expect(r?.[0]?.field).toBeUndefined();
    expect(r?.[1]?.field).toEqual({ kind: 'json', record_index: 0, pointer: '/color' });
  });

  it('同一候选里一部分可选字段非空、另一部分为 null:非空的全部保留,null 的不出现', () => {
    const r = parse(
      wrap(
        cand({
          scope: 'prod',
          effective_claimed: null,
          effective_date: '2026-01-02',
          supersedes: null,
          field: { kind: 'csv', record_index: 1, column: 2 },
        }),
        cand({
          scope: null,
          effective_claimed: false,
          effective_date: null,
          supersedes: {
            target_value: 'red',
            quote: 'q',
            field: { kind: 'json', record_index: 3, pointer: '/x' },
          },
          field: null,
        }),
      ),
    );
    expect(r).toHaveLength(2);
    const a = r?.[0] as unknown as Record<string, unknown>;
    expect(a['scope']).toBe('prod');
    expect(a['effective_date']).toBe('2026-01-02');
    expect(a['field']).toEqual({ kind: 'csv', record_index: 1, column: 2 });
    expect('effective_claimed' in a).toBe(false);
    expect('supersedes' in a).toBe(false);
    const b = r?.[1] as unknown as Record<string, unknown>;
    expect(b['effective_claimed']).toBe(false);
    expect(b['supersedes']).toEqual({
      target_value: 'red',
      quote: 'q',
      field: { kind: 'json', record_index: 3, pointer: '/x' },
    });
    expect('scope' in b).toBe(false);
    expect('effective_date' in b).toBe(false);
    expect('field' in b).toBe(false);
  });

  it('属性:任意「一部分给值、其余 null」的组合 -> 给值的原样保留,null 的缺席', () => {
    const vals: Record<string, unknown> = {
      scope: 'prod',
      effective_claimed: true,
      effective_date: '2026-02-03',
      supersedes: { target_value: 'a', quote: 'b' },
      field: { kind: 'csv', record_index: 0, column: 0 },
    };
    const keys = Object.keys(vals);
    const out = fc.check(
      fc.property(fc.subarray(keys), (given) => {
        const o: Record<string, unknown> = {};
        for (const k of keys) o[k] = given.includes(k) ? vals[k] : null;
        const r = parse(wrap(cand(o)));
        if (r === null || r.length !== 1) return false;
        const c = r[0] as unknown as Record<string, unknown>;
        return keys.every((k) =>
          given.includes(k) ? JSON.stringify(c[k]) === JSON.stringify(vals[k]) : !(k in c),
        );
      }),
      { numRuns: 100 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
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
    expect(r?.[0]?.supersedes).toStrictEqual({ target_value: 'a', quote: 'q' });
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
    [
      'json field 超安全整数 record_index',
      { field: { kind: 'json', record_index: Number.MAX_SAFE_INTEGER + 1, pointer: '/a' } },
    ],
    ['csv field 负 column', { field: { kind: 'csv', record_index: 0, column: -1 } }],
    ['csv field 小数 column', { field: { kind: 'csv', record_index: 0, column: 1.5 } }],
    ['csv field 负 record_index', { field: { kind: 'csv', record_index: -2, column: 0 } }],
    ['supersedes.field 字符串', { supersedes: { target_value: 'a', quote: 'q', field: 'x' } }],
    ['supersedes.target_value 缺失', { supersedes: { quote: 'q' } }],
    ['supersedes.target_value 数字', { supersedes: { target_value: 3, quote: 'q' } }],
    ['supersedes.target_value 对象', { supersedes: { target_value: {}, quote: 'q' } }],
    ['supersedes.quote 缺失', { supersedes: { target_value: 'a' } }],
    ['supersedes.quote 数字', { supersedes: { target_value: 'a', quote: 3 } }],
    ['supersedes.quote 数组', { supersedes: { target_value: 'a', quote: ['q'] } }],
    [
      'supersedes.field json 负 record_index',
      {
        supersedes: {
          target_value: 'a',
          quote: 'q',
          field: { kind: 'json', record_index: -1, pointer: '/a' },
        },
      },
    ],
    [
      'supersedes.field csv 负 column',
      {
        supersedes: {
          target_value: 'a',
          quote: 'q',
          field: { kind: 'csv', record_index: 0, column: -1 },
        },
      },
    ],
    [
      'supersedes.field 未知 kind',
      {
        supersedes: { target_value: 'a', quote: 'q', field: { kind: 'xml', record_index: 0 } },
      },
    ],
    ['supersedes.field 数组', { supersedes: { target_value: 'a', quote: 'q', field: [] } }],
    ['csv field 小数 record_index', { field: { kind: 'csv', record_index: 0.5, column: 0 } }],
    ['csv field column 缺失', { field: { kind: 'csv', record_index: 0 } }],
    ['csv field column 字符串', { field: { kind: 'csv', record_index: 0, column: '1' } }],
    ['json field pointer 数字', { field: { kind: 'json', record_index: 0, pointer: 5 } }],
    ['json field pointer 缺失', { field: { kind: 'json', record_index: 0 } }],
    ['json field pointer null', { field: { kind: 'json', record_index: 0, pointer: null } }],
    ['field 数组', { field: [] }],
    ['field 布尔', { field: true }],
    ['supersedes 数组', { supersedes: [] }],
    ['supersedes 数组(含合法对象)', { supersedes: [{ target_value: 'a', quote: 'q' }] }],
    ['supersedes true', { supersedes: true }],
    ['supersedes false', { supersedes: false }],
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
