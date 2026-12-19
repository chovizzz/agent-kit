import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  computeRunVerdict,
  digestOf,
  parseResult,
  parseScan,
  parseStart,
  renderResult,
  renderScan,
  renderStart,
  type AttemptKind,
  type LeakScanSummary,
  type ResultRecord,
  type StartInput,
} from '../../src/registry/records.js';
import { decodeStrict } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { AT, buildOk, evalOk, h64, leakPass, outcome, reseal, startInput } from './env.js';

/** KW5 S5.2b-3(CONTRACT §19.23):三类记录的形状 / 摘要 / 判定。纯函数,零 IO。 */

const parsedOf = (bytes: Uint8Array): Record<string, unknown> =>
  JSON.parse(decodeStrict(bytes)) as Record<string, unknown>;
const RUN = 'run-a1';
const ctx = { kind: 'eval' as AttemptKind, run_id: RUN, start_sha256: h64('s') };

describe('start 记录', () => {
  it('渲染 -> 解析往返;键集严格;不含终态字段;端点四项事实原样 unconfirmed;公开例外为真', () => {
    const { bytes, record } = renderStart(startInput(RUN));
    expect(parseStart(bytes)).toEqual(record);
    const o = parsedOf(bytes);
    expect(Object.keys(o).sort()).toEqual(
      [
        'adapter',
        'budget_confirmation_ref',
        'corpus_commit_sha',
        'corpus_lock_sha256',
        'endpoint_facts',
        'endpoint_origin_sha256',
        'eval_lock_sha256',
        'gates',
        'kind',
        'kw_attempt_registry',
        'model',
        'prompt_versions',
        'protocol',
        'public_exception_authorized',
        'row',
        'run_id',
        'run_location',
        'self_sha256',
        'started_at',
        'tool_commit_sha',
        'tool_version',
        'wire_version',
      ].sort(),
    );
    expect(o['public_exception_authorized']).toBe(true);
    expect(Object.values(o['endpoint_facts'] as object)).toEqual([
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
    ]);
    expect(Object.isFrozen(record)).toBe(true);
    expect(decodeStrict(bytes).endsWith('}\n')).toBe(true);
  });

  const cases: Array<[string, (i: Record<string, unknown>) => void]> = [
    ['多余键', (i) => (i['extra'] = 1)],
    ['缺键', (i) => delete i['model']],
    ['run_id 形状', (i) => (i['run_id'] = 'Bad_ID')],
    ['kind 未知', (i) => (i['kind'] = 'bogus')],
    ['语料键集配合成 kind', (i) => (i['kind'] = 'smoke')],
    ['eval 缺题集锁', (i) => (i['eval_lock_sha256'] = null)],
    ['build 带题集锁', (i) => ((i['kind'] = 'build'), (i['eval_lock_sha256'] = h64('x')))],
    ['摘要不是十六进制', (i) => (i['corpus_lock_sha256'] = 'zz')],
    ['提交号过短', (i) => (i['corpus_commit_sha'] = 'abc')],
    ['时间非规范', (i) => (i['started_at'] = '2026-12-18 00:00:00')],
    ['模型名含空白', (i) => (i['model'] = 'a b')],
    ['模型名非 ASCII', (i) => (i['model'] = 'm\u00e9')],
    ['闸状态非 passed', (i) => (i['gates'] = { g1: 'failed' })],
    ['闸为空', (i) => (i['gates'] = {})],
    ['提示词版本为空', (i) => (i['prompt_versions'] = {})],
    // 普通对象赋值 `__proto__` 会触发原型 setter 而静默丢键(此前会被当成「一个合法版本」放行)
    ['提示词版本键为 __proto__', (i) => (i['prompt_versions'] = JSON.parse('{"__proto__":"v1"}'))],
    ['预算引用多键', (i) => (i['budget_confirmation_ref'] = { quota_id: h64('q'), x: 1 })],
    ['数值不可序列化', (i) => (i['model'] = Number.NaN)],
  ];
  it.each(cases)('输入非法被拒(input):%s', async (_t, mut) => {
    const i = { ...startInput(RUN) } as Record<string, unknown>;
    mut(i);
    const r = await outcome(Promise.resolve().then(() => renderStart(i as StartInput)));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('E_REGISTRY');
      expect(r.reason).toBe('input');
    }
  });

  it('常量不可改:端点事实被改成别的取值 / 公开例外为假 -> 即使自摘要重算也拒(record)', () => {
    const o = parsedOf(renderStart(startInput(RUN)).bytes);
    const facts = { ...(o['endpoint_facts'] as Record<string, string>), retention: 'confirmed' };
    expect(() => parseStart(reseal({ ...o, endpoint_facts: facts }))).toThrow();
    expect(() => parseStart(reseal({ ...o, public_exception_authorized: false }))).toThrow();
    // 对照:不改任何字段重算自摘要,仍可解析(排除「重算本身就坏了」)
    expect(() => parseStart(reseal(o))).not.toThrow();
  });
});

describe('result / scan 记录', () => {
  it('result:往返;键集;outcome 按 kind 固定形状(build 的形状放进 eval 即拒)', () => {
    const e = renderResult(ctx, evalOk);
    expect(parseResult(e.bytes, ctx)).toEqual(e.record);
    expect(Object.keys(parsedOf(e.bytes)).sort()).toEqual(
      [
        'ended_at',
        'kw_attempt_registry',
        'outcome',
        'row',
        'run_id',
        'self_sha256',
        'start_sha256',
        'terminal',
        'tokens_charged',
      ].sort(),
    );
    expect(() => renderResult(ctx, buildOk)).toThrow();
    expect(() => renderResult({ ...ctx, kind: 'build' }, evalOk)).toThrow();
    expect(() => renderResult({ ...ctx, kind: 'build' }, buildOk)).not.toThrow();
    // run_id 不符 / 负数 / 非整数 token
    expect(() => parseResult(e.bytes, { ...ctx, run_id: 'run-b2' })).toThrow();
    expect(() => renderResult(ctx, { ...evalOk, tokens_charged: -1 })).toThrow();
    expect(() => renderResult(ctx, { ...evalOk, tokens_charged: 1.5 })).toThrow();
    expect(() =>
      renderResult(ctx, { ...evalOk, terminal: 'whatever' as unknown as 'failed' }),
    ).toThrow();
  });

  it('scan:run_verdict 由 computeRunVerdict 派生;verdict_inputs_sha256 必须与内容一致;链接摘要键齐', () => {
    const res = renderResult(ctx, evalOk);
    const s = renderScan(ctx, res.record, digestOf(res.bytes), leakPass, AT);
    expect(s.record.run_verdict).toBe('pass');
    expect(parseScan(s.bytes, { run_id: RUN })).toEqual(s.record);
    const o = parsedOf(s.bytes);
    expect(Object.keys(o).sort()).toEqual(
      [
        'at',
        'kw_attempt_registry',
        'leak_scan',
        'result_sha256',
        'row',
        'run_id',
        'run_verdict',
        'self_sha256',
        'start_sha256',
        'verdict_inputs_sha256',
      ].sort(),
    );
    // 改 run_verdict 或扫描摘要后重算自摘要:verdict_inputs 不符 -> 拒
    expect(() =>
      parseScan(reseal({ ...o, verdict_inputs_sha256: h64('other') }), { run_id: RUN }),
    ).toThrow();
    expect(() =>
      parseScan(reseal({ ...o, leak_scan: { ...leakPass, surfaces: ['x_y'] } }), { run_id: RUN }),
    ).toThrow();
    // 无终态:result_sha256 为 null,verdict 为 fail
    const lost = renderScan(ctx, null, null, leakPass, AT);
    expect(lost.record.result_sha256).toBeNull();
    expect(lost.record.run_verdict).toBe('fail');
  });

  it.each([
    ['pass 缺封存号', { ...leakPass, seal_id: null }],
    ['pass 缺通过摘要', { ...leakPass, pass_sha256: null }],
    ['pass 面为空', { ...leakPass, surfaces: [] }],
    [
      'absent 带封存号',
      { verdict: 'absent', seal_id: h64('s').slice(0, 32), pass_sha256: null, surfaces: [] },
    ],
    ['hit 带通过摘要', { ...leakPass, verdict: 'hit' }],
    ['面重复', { ...leakPass, surfaces: ['a', 'a'] }],
    ['面名非法', { ...leakPass, surfaces: ['A-B'] }],
    ['多键', { ...leakPass, extra: 1 }],
  ])('扫描摘要自相矛盾被拒:%s', (_t, leak) => {
    expect(() => renderScan(ctx, null, null, leak as unknown as LeakScanSummary, AT)).toThrow();
  });
});

describe('P11 摘要:任一记录任一字节翻转 -> 解析必拒', () => {
  const res = renderResult(ctx, evalOk);
  const scan = renderScan(ctx, res.record, digestOf(res.bytes), leakPass, AT);
  const start = renderStart(startInput(RUN));
  const flipAt = (b: Uint8Array, i: number, mask: number): Uint8Array => {
    const c = new Uint8Array(b);
    c[i] = (c[i] as number) ^ mask;
    return c;
  };
  it('start / result / scan 的每个字节、两种位翻转,全部被拒(穷举)', () => {
    const parsers: Array<[string, Uint8Array, (b: Uint8Array) => unknown]> = [
      ['start', start.bytes, parseStart],
      ['result', res.bytes, (b) => parseResult(b, ctx)],
      ['scan', scan.bytes, (b) => parseScan(b, { run_id: RUN })],
    ];
    for (const [name, bytes, parse] of parsers) {
      expect(() => parse(bytes), `${name} 原件`).not.toThrow();
      let accepted = 0;
      for (let i = 0; i < bytes.length; i++)
        for (const m of [0x01, 0x80]) {
          try {
            parse(flipAt(bytes, i, m));
            accepted++;
          } catch {
            // 预期
          }
        }
      expect(accepted, `${name} 被接受的翻转数`).toBe(0);
    }
  });
  it('截断 / 追加 / 空 / 超长 -> 拒', () => {
    for (const cut of [0, 1, start.bytes.length - 1])
      expect(() => parseStart(start.bytes.slice(0, cut))).toThrow();
    expect(() => parseStart(new Uint8Array([...start.bytes, 0x0a]))).toThrow();
    expect(() => parseStart(new Uint8Array(70 * 1024))).toThrow();
  });
});

describe('P10 computeRunVerdict:笛卡尔枚举,仅一种组合是 pass', () => {
  const sha = h64('r');
  const resultsOf = (kind: AttemptKind): Array<ResultRecord | null> => {
    const outs: unknown[] =
      kind === 'build'
        ? [true, false].flatMap((published) =>
            [true, false].map((failed_ratio_ok) => ({ published, failed_ratio_ok })),
          )
        : [true, false].flatMap((passed) =>
            (['ok', 'failed', 'absent', 'bogus'] as const).flatMap((identity_proof) =>
              [{ a: true, b: true }, { a: true, b: false }, {}].map((thresholds_passed) => ({
                passed,
                identity_proof,
                thresholds_passed,
              })),
            ),
          );
    const terms = ['completed', 'aborted', 'budget_exhausted', 'failed', 'unknown'];
    const rs: Array<ResultRecord | null> = [null];
    for (const terminal of terms)
      for (const outcome of outs)
        rs.push({
          kw_attempt_registry: 1,
          row: 'result',
          run_id: RUN,
          start_sha256: sha,
          terminal,
          tokens_charged: 1,
          outcome,
          ended_at: AT,
          self_sha256: sha,
        } as unknown as ResultRecord);
    return rs;
  };
  const leaks: LeakScanSummary[] = [];
  for (const verdict of ['pass', 'hit', 'failed', 'absent', 'bogus'])
    for (const seal of [null, h64('x').slice(0, 32), 'short'])
      for (const pass of [null, h64('p'), 'short'])
        for (const surfaces of [[], ['a']])
          leaks.push({
            verdict,
            seal_id: seal,
            pass_sha256: pass,
            surfaces,
          } as unknown as LeakScanSummary);

  it.each([['build'], ['eval']] as const)('%s:全覆盖,恰一种组合通过', (kind) => {
    const passing: string[] = [];
    let total = 0;
    for (const r of resultsOf(kind))
      for (const l of leaks) {
        total++;
        if (computeRunVerdict(kind, r, l) === 'pass')
          passing.push(JSON.stringify({ r: r?.terminal, o: r?.outcome, l }));
      }
    expect(total).toBeGreaterThan(1000);
    expect(passing.length).toBe(1);
    expect(passing[0]).toContain('"completed"');
    expect(passing[0]).toContain('"verdict":"pass"');
  });

  it('未知 kind(运行时越界取值)一律 fail,不落入 eval 分支', () => {
    const r = renderResult(ctx, evalOk).record;
    expect(computeRunVerdict('eval', r, leakPass)).toBe('pass');
    expect(computeRunVerdict('bogus' as unknown as AttemptKind, r, leakPass)).toBe('fail');
  });

  it('属性:随机组合下 pass <=> 终态 completed 且 outcome 全真且扫描 pass(带摘要与面)', async () => {
    await holds(
      fc.property(
        fc.constantFrom<AttemptKind>('build', 'eval'),
        fc.boolean(),
        fc.constantFrom('completed', 'aborted', 'failed', 'budget_exhausted'),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom('pass', 'hit', 'failed', 'absent'),
        (kind, hasResult, terminal, b1, b2, lv) => {
          const outcome =
            kind === 'build'
              ? { published: b1, failed_ratio_ok: b2 }
              : {
                  passed: b1,
                  identity_proof: b2 ? 'ok' : 'failed',
                  thresholds_passed: { a: true },
                };
          const result = hasResult
            ? ({ terminal, tokens_charged: 0, outcome } as unknown as ResultRecord)
            : null;
          const leak = { ...leakPass, verdict: lv } as LeakScanSummary;
          const expected = hasResult && terminal === 'completed' && b1 && b2 && lv === 'pass';
          expect(computeRunVerdict(kind, result, leak)).toBe(expected ? 'pass' : 'fail');
        },
      ),
      { numRuns: 200 },
    );
  });
});
