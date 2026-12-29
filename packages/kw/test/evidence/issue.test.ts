import { describe, expect, it } from 'vitest';
import { createAuthenticator } from '../../src/evidence/auth.js';
import { FakeSupportJudge, judgeFromScript } from '../../src/evidence/judge.js';
import { HEDGE_EN, HEDGE_ZH, isHedgedText } from '../../src/evidence/hedge.js';
import { assertVerdictCoverage, buildJudgeRequest, factIdOf } from '../../src/evidence/issue.js';
import type { VerifyOutcome } from '../../src/evidence/verifier.js';
import { createMerger, MERGER_RULES_VERSION } from '../../src/merge/merger.js';
import type {
  FieldName,
  IssuedRecord,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../../src/ports/types.js';
import type { Fact } from '../../src/ports/types.js';
import { SNAP_DATE } from '../helpers/world.js';
import type { World } from '../helpers/world.js';
import { buildPipe, codeOf, issuedRecord } from '../helpers/pipe.js';

const docs = (w: World): void => {
  w.addSource('docs', '/c/docs', { authority: 90 });
  w.mem.writeFile(
    '/c/docs/a.md',
    '# Alpha\n状态:即日起启用。会议日期 2026-01-05。草案:拟改为 B。\nStatus: proposed rollout only.\nThe launch is final.\n',
  );
};

const judgeWith = (
  v: Partial<Record<FieldName, Verdict>>,
  match: (r: JudgeRequest) => boolean = () => true,
): FakeSupportJudge => new FakeSupportJudge({ rules: [{ match, verdicts: v }] });

function mergeOne(
  p: { auth: ReturnType<typeof createAuthenticator> },
  records: IssuedRecord[],
): Fact[] {
  return createMerger(p.auth).merge({
    records,
    lost: new Map(),
    hints: [],
    holds: [],
    snapshot_date: SNAP_DATE,
    rules_version: MERGER_RULES_VERSION,
    project: 'demo',
  }).facts;
}

describe('T4.1 / T4.2 语义判定:真引文假结论', () => {
  it('T4.1 statement=unsupported:不签发、缺口 semantic_unsupported + RejectedHint;Merger 收不到、事实不出现', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ statement: 'unsupported' }) });
    const o = await p.verify(p.chunkOf('docs/a.md'), {
      quote: '即日起启用',
      effective_claimed: true,
    });
    expect(o.kind).toBe('gap');
    if (o.kind !== 'gap') return;
    expect(o.code).toBe('semantic_unsupported');
    expect(o.hint).toMatchObject({
      authority: 90,
      value_norm: 'done',
      reason: 'statement_or_value',
    });
    // Merger 收到的记录集不含它:把全部结果里的已签发记录喂给 Merger,没有事实
    const outcomes: VerifyOutcome[] = [o];
    const records = outcomes.flatMap((x) => (x.kind === 'issued' ? [x.record] : []));
    expect(records).toEqual([]);
    expect(mergeOne(p, records)).toEqual([]);
  });
  it.each(['unsupported', 'partial'] as const)('T4.2 value=%s:整条丢弃', async (v) => {
    const p = await buildPipe(docs, { judge: judgeWith({ value: v }) });
    const o = await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' });
    expect(o).toMatchObject({ kind: 'gap', code: 'semantic_unsupported' });
  });
  it('statement=partial 同样整条丢弃', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ statement: 'partial' }) });
    expect((await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' })).kind).toBe('gap');
  });
  it('正向控制:全 supported 时同一候选被签发(判定器是唯一差别)', async () => {
    const p = await buildPipe(docs);
    expect((await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' })).kind).toBe('issued');
  });
  it('T4.7 entity=unsupported(真引文挂错实体):整条丢弃 + RejectedHint,不出事实', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ entity: 'unsupported' }) });
    const o = await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' });
    expect(o).toMatchObject({
      kind: 'gap',
      code: 'semantic_unsupported',
      hint: { reason: 'entity_or_attribute' },
    });
  });
  it('attribute=partial 同样整条丢弃(防止真引文挂错属性)', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ attribute: 'partial' }) });
    expect(await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' })).toMatchObject({
      kind: 'gap',
      hint: { reason: 'entity_or_attribute' },
    });
  });
});

describe('生效 / 日期 / 取代目标', () => {
  it('T4.3 effective=supported 但 effective_date=partial:只去掉日期,has_effective_statement=true,仍可 current', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ effective_date: 'partial' }) });
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), {
        quote: '即日起启用',
        effective_claimed: true,
        effective_date: '2026-01-05',
      }),
    );
    expect(r.has_effective_statement).toBe(true);
    expect(r.claim.effective_date).toBeUndefined();
    const f = mergeOne(p, [r]);
    expect(f[0]?.rows[0]).toMatchObject({ status: 'current', reason: 'current' });
  });
  it('T4.3 effective=unsupported -> has_effective_statement=false -> unconfirmed(no_effective_statement)', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ effective: 'unsupported' }) });
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), {
        quote: '会议日期 2026-01-05',
        effective_claimed: true,
      }),
    );
    expect(r.has_effective_statement).toBe(false);
    expect(mergeOne(p, [r])[0]?.rows[0]).toMatchObject({
      status: 'unconfirmed',
      reason: 'no_effective_statement',
    });
  });
  it('T4.8 引文是会议日期:effective=unsupported -> unconfirmed(no_effective_statement);候选未声明生效也一样', async () => {
    const p = await buildPipe(docs);
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), { quote: '会议日期 2026-01-05' }),
    );
    expect(r.has_effective_statement).toBe(false);
    expect(mergeOne(p, [r])[0]?.rows[0]?.reason).toBe('no_effective_statement');
  });
  it('T4.9 「即日起启用」无日期、effective=supported:eff=true,无其他阻断时 current', async () => {
    const p = await buildPipe(docs);
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用', effective_claimed: true }),
    );
    expect(r.has_effective_statement).toBe(true);
    expect(r.claim.effective_date).toBeUndefined();
    expect(mergeOne(p, [r])[0]?.outcome).toBe('current');
  });
  it('T4.10 取代引文提到 A、候选 target_value 填 B(supersedes_target=unsupported):取代边丢弃,B 不变 superseded', async () => {
    const p = await buildPipe(docs, { judge: judgeWith({ supersedes_target: 'unsupported' }) });
    const c = p.chunkOf('docs/a.md');
    const newer = await p.verify(c, {
      quote: 'The launch is final',
      value: 'A2',
      effective_claimed: true,
      supersedes: { target_value: 'B', quote: '草案:拟改为 B' },
    });
    expect(newer.kind === 'issued' && newer.notes.supersede_edge_rejected).toBe(true);
    const rNew = issuedRecord(newer);
    expect(rNew.claim.supersedes).toBeUndefined();
    const rOld = issuedRecord(
      await p.verify(c, { quote: '即日起启用', value: 'B', effective_claimed: true }),
    );
    const rows = mergeOne(p, [rNew, rOld])[0]?.rows ?? [];
    expect(rows.find((x) => x.value_norm === 'b')?.status).not.toBe('superseded');
  });
  it('scope 非 supported:回退源的 scope 规则值;supported 时保留候选自带的值', async () => {
    const q = (v: Verdict) => buildPipe(docs, { judge: judgeWith({ scope: v }) });
    const bad = await q('unsupported');
    expect(
      issuedRecord(
        await bad.verify(bad.chunkOf('docs/a.md'), { quote: '即日起启用', scope: 'prod' }),
      ).claim.scope,
    ).toBe('*');
    const ok = await q('supported');
    expect(
      issuedRecord(await ok.verify(ok.chunkOf('docs/a.md'), { quote: '即日起启用', scope: 'prod' }))
        .claim.scope,
    ).toBe('prod');
  });
  it('authority 取自源配置,永不取候选自报', async () => {
    const p = await buildPipe(docs);
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用', authority: 10 } as never),
    );
    expect(r.authority).toBe(90);
  });
});

describe('T4.4 否定 / 草案词表(hedged)', () => {
  it('引文含「草案」-> hedged=true -> unconfirmed(hedged),且不使他值被取代', async () => {
    const p = await buildPipe(docs);
    const c = p.chunkOf('docs/a.md');
    const h = issuedRecord(
      await p.verify(c, {
        quote: '草案:拟改为 B',
        value: 'B',
        effective_claimed: true,
        supersedes: { target_value: 'A', quote: '草案:拟改为 B' },
      }),
    );
    expect(h.hedged).toBe(true);
    const a = issuedRecord(
      await p.verify(c, { quote: 'The launch is final', value: 'A', effective_claimed: true }),
    );
    expect(a.hedged).toBe(false);
    const f = mergeOne(p, [h, a])[0];
    expect(f?.rows.find((x) => x.value_norm === 'b')).toMatchObject({
      status: 'unconfirmed',
      reason: 'hedged',
    });
    expect(f?.rows.find((x) => x.value_norm === 'a')).toMatchObject({ status: 'current' });
  });
  it('en:引文含 proposed -> hedged;词边界:`proposedly` / `notable` 不命中', async () => {
    const p = await buildPipe((w) => {
      w.cfg.project.language = 'en';
      docs(w);
      w.mem.writeFile(
        '/c/docs/a.md',
        '# A\nStatus: proposed rollout only.\nIt is notable and plainly done.\n',
      );
    });
    const c = p.chunkOf('docs/a.md');
    expect(issuedRecord(await p.verify(c, { quote: 'proposed rollout' })).hedged).toBe(true);
    expect(issuedRecord(await p.verify(c, { quote: 'notable and plainly' })).hedged).toBe(false);
  });
  it('陈述(statement)命中词表同样 hedged;词表整体覆盖契约列出的词', () => {
    for (const w of HEDGE_ZH) expect(isHedgedText(`前${w}后`, 'zh')).toBe(true);
    for (const w of HEDGE_EN) expect(isHedgedText(`it is ${w} now`, 'en')).toBe(true);
    expect(isHedgedText('this is final', 'en')).toBe(false);
    expect(isHedgedText('已确认', 'zh')).toBe(false);
    expect(isHedgedText('NOT yet', 'en')).toBe(true); // 大小写不敏感
    expect(isHedgedText('no  longer used', 'en')).toBe(true);
  });
  it('statement 含草案词而引文不含 -> hedged', async () => {
    const p = await buildPipe(docs);
    const r = issuedRecord(
      await p.verify(p.chunkOf('docs/a.md'), {
        quote: 'The launch is final',
        statement: 'launch is 计划 final',
      }),
    );
    expect(r.hedged).toBe(true);
  });
});

describe('T4.5 签发校验(MAC)', () => {
  it('被改动 mac / 被改动内容 / 另一把密钥签的 / 手工构造的记录 -> E_RECORD_UNSIGNED,整次合并失败', async () => {
    const p = await buildPipe(docs);
    const c = p.chunkOf('docs/a.md');
    const good = issuedRecord(await p.verify(c, { quote: '即日起启用', effective_claimed: true }));
    const good2 = issuedRecord(
      await p.verify(c, { quote: 'The launch is final', value: 'other', effective_claimed: true }),
    );
    expect(mergeOne(p, [good, good2])).toHaveLength(1);
    const flip = good.mac.startsWith('0') ? '1' : '0';
    const badMac = { ...good, mac: flip + good.mac.slice(1) };
    const tampered = { ...good, authority: 100 };
    const { mac: oldMac, ...unsigned } = good;
    expect(oldMac).toBe(good.mac);
    const foreign = createAuthenticator().sign(unsigned);
    const handmade = { ...good, mac: 'x' };
    const noMac = { ...good } as Partial<IssuedRecord>;
    delete noMac.mac;
    for (const bad of [badMac, tampered, foreign, handmade, noMac as IssuedRecord]) {
      expect(await codeOf(Promise.resolve().then(() => mergeOne(p, [good2, bad])))).toBe(
        'E_RECORD_UNSIGNED',
      );
    }
    // 密钥隔离:另一把密钥的 verify 也拒绝本记录
    expect(createAuthenticator().verify(good)).toBe(false);
    expect(p.auth.verify(good)).toBe(true);
  });
});

describe('T4.6 判定器契约(覆盖全部字段;fake 与真判定器同样被拒)', () => {
  const incomplete: SupportJudge = {
    async judge(req): Promise<JudgeResult> {
      const keys = Object.keys(req.fields) as FieldName[];
      const verdicts: Partial<Record<FieldName, Verdict>> = {};
      for (const k of keys.slice(1)) verdicts[k] = 'supported';
      return { kind: 'ok', verdicts };
    },
  };
  it('verdicts 缺字段 -> E_JUDGE_INCOMPLETE(自写判定器)', async () => {
    const p = await buildPipe(docs, { judge: incomplete });
    expect(await codeOf(p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' }))).toBe(
      'E_JUDGE_INCOMPLETE',
    );
  });
  it('strict 的 fake:规则没覆盖全部请求字段 -> E_JUDGE_INCOMPLETE;非 strict 的 fake 用 default 补全(声明在案)', async () => {
    const strict = new FakeSupportJudge({
      rules: [{ match: () => true, verdicts: { entity: 'supported' } }],
      strict: true,
    });
    await expect(
      strict.judge({ chunk_text: 'c', quote: 'qqqq', fields: { entity: 'e', attribute: 'a' } }),
    ).rejects.toMatchObject({ code: 'E_JUDGE_INCOMPLETE' });
    const lax = new FakeSupportJudge({
      rules: [{ match: () => true, verdicts: { entity: 'unsupported' } }],
      default: 'partial',
    });
    const r = await lax.judge({
      chunk_text: 'c',
      quote: 'qqqq',
      fields: { entity: 'e', attribute: 'a' },
    });
    expect(r).toEqual({ kind: 'ok', verdicts: { entity: 'unsupported', attribute: 'partial' } });
  });
  it('assertVerdictCoverage 直接单测:缺任一请求字段即抛', () => {
    const req: JudgeRequest = {
      chunk_text: 'c',
      quote: 'qqqq',
      fields: { entity: 'e', attribute: 'a', value: 'v' },
    };
    expect(() =>
      assertVerdictCoverage(req, {
        kind: 'ok',
        verdicts: { entity: 'supported', attribute: 'supported', value: 'supported' },
      }),
    ).not.toThrow();
    expect(() =>
      assertVerdictCoverage(req, {
        kind: 'ok',
        verdicts: { entity: 'supported', attribute: 'supported' },
      }),
    ).toThrow(/E_JUDGE_INCOMPLETE/);
    expect(() => assertVerdictCoverage(req, { kind: 'ok', verdicts: {} })).toThrow(
      /E_JUDGE_INCOMPLETE/,
    );
  });
});

describe('判定请求与失败路径', () => {
  it('fields 恒含 entity 与 attribute;其余按候选实际携带的字段加入;chunk_text 是完整块', async () => {
    const seen: JudgeRequest[] = [];
    const spy: SupportJudge = {
      async judge(req) {
        seen.push(req);
        return {
          kind: 'ok',
          verdicts: Object.fromEntries(
            Object.keys(req.fields).map((k) => [k, 'supported']),
          ) as never,
        };
      },
    };
    const p = await buildPipe(docs, { judge: spy });
    const c = p.chunkOf('docs/a.md');
    await p.verify(c, { quote: '即日起启用' });
    await p.verify(c, {
      quote: 'The launch is final',
      effective_claimed: true,
      effective_date: '2026-01-05',
      scope: 'prod',
      supersedes: { target_value: 'old', quote: '即日起启用' },
    });
    expect(Object.keys(seen[0]?.fields ?? {}).sort()).toEqual([
      'attribute',
      'entity',
      'statement',
      'value',
    ]);
    expect(Object.keys(seen[1]?.fields ?? {}).sort()).toEqual([
      'attribute',
      'effective',
      'effective_date',
      'entity',
      'scope',
      'statement',
      'supersedes_target',
      'value',
    ]);
    expect(seen[0]?.chunk_text).toBe(c.text);
    expect(seen[0]?.fields.entity).toBe('task:k:alpha');
    const direct = buildJudgeRequest({
      entity_type: 't',
      entity_key: 'k',
      attribute: 'a',
      statement: 's',
      value: 'v',
      effective_claimed: false,
      scope_claimed: false,
      quote: 'q',
      chunk_text: 'x',
    } as unknown as Parameters<typeof buildJudgeRequest>[0]);
    expect(Object.keys(direct.fields).sort()).toEqual([
      'attribute',
      'entity',
      'statement',
      'value',
    ]);
  });
  it.each([
    ['policy_refusal', { kind: 'gap', code: 'judge_refused' }],
    ['retryable', { kind: 'judge_failed', cause: 'retryable' }],
    ['protocol_error', { kind: 'judge_failed', cause: 'protocol_error' }],
    ['usage_unknown', { kind: 'judge_failed', cause: 'usage_unknown' }],
  ] as const)('判定器 failed(%s)的处理', async (cause, expected) => {
    const p = await buildPipe(docs, {
      judge: new FakeSupportJudge({ rules: [{ match: () => true, fail: cause }] }),
    });
    expect(await p.verify(p.chunkOf('docs/a.md'), { quote: '即日起启用' })).toMatchObject(expected);
  });
  it('fake.judge_script 声明式规则:quote_contains 命中;default 生效', async () => {
    const j = judgeFromScript({
      rules: [
        { quote_contains: '草案', verdicts: { statement: 'unsupported' } },
        { quote_contains: '拒绝', fail: 'policy_refusal' },
      ],
      default: 'supported',
    });
    const p = await buildPipe(docs, { judge: j });
    const c = p.chunkOf('docs/a.md');
    expect((await p.verify(c, { quote: '草案:拟改为 B' })).kind).toBe('gap');
    expect((await p.verify(c, { quote: '即日起启用' })).kind).toBe('issued');
  });
  it('judgeFromScript:先匹配先得(顺序决定结果);拒绝分支返回 failed 且原因逐字', async () => {
    const req = (quote: string): Parameters<FakeSupportJudge['judge']>[0] => ({
      chunk_text: 'x',
      quote,
      fields: { statement: 's' },
    });
    const ab = judgeFromScript({
      rules: [
        { quote_contains: 'AB', verdicts: { statement: 'unsupported' } },
        { quote_contains: 'A', fail: 'policy_refusal' },
      ],
    });
    // 同时命中两条:先出现的 verdicts 规则生效,fail 规则不生效
    expect(await ab.judge(req('xABx'))).toEqual({
      kind: 'ok',
      verdicts: { statement: 'unsupported' },
    });
    // 顺序对调:fail 先命中
    const ba = judgeFromScript({
      rules: [
        { quote_contains: 'A', fail: 'policy_refusal' },
        { quote_contains: 'AB', verdicts: { statement: 'unsupported' } },
      ],
    });
    expect(await ba.judge(req('xABx'))).toEqual({ kind: 'failed', cause: 'policy_refusal' });
    // 无规则命中:default
    expect(await ab.judge(req('zzz'))).toEqual({
      kind: 'ok',
      verdicts: { statement: 'supported' },
    });
  });
  it('签发后的记录:v=1、record_id 稳定、MAC 可被同一把密钥验证、verdicts 原样带入', async () => {
    const p = await buildPipe(docs);
    const c = p.chunkOf('docs/a.md');
    const a = issuedRecord(await p.verify(c, { quote: '即日起启用' }));
    const b = issuedRecord(await p.verify(c, { quote: '即日起启用' }));
    expect(a.v).toBe(1);
    expect(a.record_id).toBe(b.record_id);
    expect(a.record_id).toMatch(/^[0-9a-f]{32}$/);
    expect(a.mac).toMatch(/^[0-9a-f]{64}$/);
    expect(p.auth.verify(a)).toBe(true);
    expect(a.verdicts.entity).toBe('supported');
    expect(a.claim.entity_key).toBe('k:alpha');
  });
});

describe('M-JUDGE-EFFECTIVE / M-HEDGE / M-HINT 补充负例', () => {
  it('候选未声明生效、判定器却多报 effective=supported:has_effective_statement 仍为 false', async () => {
    const overReport: SupportJudge = {
      async judge(req: JudgeRequest): Promise<JudgeResult> {
        const verdicts: Partial<Record<FieldName, Verdict>> = {};
        for (const k of Object.keys(req.fields) as FieldName[]) verdicts[k] = 'supported';
        verdicts.effective = 'supported';
        return { kind: 'ok', verdicts };
      },
    };
    const p = await buildPipe(docs, { judge: overReport });
    const c = p.chunkOf('docs/a.md');
    const unclaimed = issuedRecord(await p.verify(c, { quote: '即日起启用' }));
    expect(unclaimed.has_effective_statement).toBe(false);
    // 正向控制:声明了生效且被核实 -> true
    const claimed = issuedRecord(
      await p.verify(c, { quote: '即日起启用', effective_claimed: true }),
    );
    expect(claimed.has_effective_statement).toBe(true);
  });
  it('en 词表有左边界:词出现在别的单词 / 标识符末尾不命中,独立出现才命中', () => {
    for (const t of ['we cannot go', 'a snot here', 'Tomay', 'foo_not set', 'v2may']) {
      expect(isHedgedText(t, 'en'), t).toBe(false);
    }
    for (const t of ['do not go', '(may) change', 'x-not-y']) {
      expect(isHedgedText(t, 'en'), t).toBe(true);
    }
  });
  it('quote_ambiguous 同样产生 RejectedHint(键可确定时),reason 为 quote_ambiguous', async () => {
    const p = await buildPipe((w) => {
      w.addSource('hi', '/c/hi', { authority: 90 });
      w.mem.writeFile('/c/hi/a.md', '# Alpha\nthe same words twice, the same words again\n');
    });
    const o = await p.verify(p.chunkOf('hi/a.md'), { quote: 'the same words' });
    expect(o).toMatchObject({ kind: 'rejected', code: 'quote_ambiguous' });
    expect(o.kind === 'rejected' ? o.hint : undefined).toMatchObject({
      authority: 90,
      value_norm: 'done',
      reason: 'quote_ambiguous',
    });
  });
  it('RejectedHint 的 fact_id 用候选自带的 scope,缺省才回退到源的 scope 规则值', async () => {
    const p = await buildPipe((w) => {
      w.addSource('hi', '/c/hi', { authority: 90 });
      w.mem.writeFile('/c/hi/a.md', '# Alpha\nbody text here\n');
    });
    const c = p.chunkOf('hi/a.md');
    const withScope = await p.verify(c, { quote: 'not there at all', scope: 'prod' });
    const noScope = await p.verify(c, { quote: 'not there at all' });
    const idOf = (scope: string): string => factIdOf('demo', 'task', 'k:alpha', 'status', scope);
    expect(withScope.kind === 'rejected' ? withScope.hint?.fact_id : undefined).toBe(idOf('prod'));
    expect(noScope.kind === 'rejected' ? noScope.hint?.fact_id : undefined).toBe(idOf('*'));
  });
});
