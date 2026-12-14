/**
 * D2 S1-a(W0-43):候选证据摘要入权威记录。
 *  - 摘要纯函数:与证据书写顺序无关、对 sig / excerpt 任一变化敏感(fast-check);
 *  - 创建写入:`newRecord` 带 `evidence_sha256`;schema strict(畸形值 / 未知键被拒);
 *  - 比对:证据被换而规则文件与聚类签名不变 → `gateFacts` / `promoteFacts` 都为 `null`(原 `facts-provider.ts` 的「已知缺口」);
 *  - 旧版记录(无摘要):读不受影响(不卡减影响 / 回滚),但 `growthEvidenceTrusted` = false(增影响 fail-closed);
 *  - 跨转移不可变:任一转移后 `evidence_sha256` 与转移前逐字节相同。
 * 生产零行为变化:本文件不触及任何增影响汇点。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PersonalLifecycleRecordSchema,
  type PersonalLifecycleRecord,
} from '../../../src/contracts/rsi-personal.js';
import { newRecord } from '../../../src/rsi/personal/candidate-record.js';
import {
  evidenceDigestOf,
  evidenceDigestVerdict,
} from '../../../src/rsi/personal/evidence-digest.js';
import { makeFactsProvider } from '../../../src/rsi/personal/facts/facts-provider.js';
import { growthEvidenceTrusted } from '../../../src/rsi/personal/facts/facts-pure.js';
import { isRefusal, transition } from '../../../src/rsi/personal/transition.js';
import type { TransitionEvent } from '../../../src/rsi/personal/transition-table.js';
import type { Signal } from '../../../src/contracts/signal.js';
import { DEFAULT_SIGNALS, NOW, toolSignal } from '../personal/w3-fixture.js';
import { E, ctxFor, rec } from '../personal/transition-fixture.js';
import { fingerprintOf, makeWorld, readersOf, type FactsWorld } from '../d1a/facts-world.js';

const realOf = (w: FactsWorld) =>
  makeFactsProvider({ readers: readersOf(w), fingerprint: fingerprintOf, now: () => NOW });

const item = fc.record({
  sig: fc.string({ minLength: 1, maxLength: 8 }),
  excerpt: fc.string({ maxLength: 12 }),
});
const items = fc.array(item, { minLength: 1, maxLength: 6 });

/** 不带摘要的旧版记录(去掉键,不写 undefined) */
const legacyOf = (r: PersonalLifecycleRecord): PersonalLifecycleRecord => {
  const rest: Partial<PersonalLifecycleRecord> = { ...r };
  delete rest.evidence_sha256;
  return PersonalLifecycleRecordSchema.parse(rest);
};

type Ev = FactsWorld['sp']['proposal']['evidence'];

/** 世界里把暂存提案证据换成 `mk(原证据)`(规则文件、聚类签名不变);库里另备第 4 条信号供替换用 */
function withEvidence(mk: (ev: Ev, extra: Signal) => Ev): FactsWorld {
  const extra = toolSignal(4, '2026-11-04', 4);
  const w = makeWorld({ signals: [...DEFAULT_SIGNALS, toolSignal(3, '2026-11-03', 3)] });
  w.signals = [...w.signals, extra];
  w.sp = { ...w.sp, proposal: { ...w.sp.proposal, evidence: mk(w.sp.proposal.evidence, extra) } };
  return w;
}

/** 等长替换:第 0 条换成库里另一条信号(条数不变,聚类签名相同) */
const swapped = (): FactsWorld =>
  withEvidence((ev, x) => [
    { sig: x.sig_id, project_key: ev[0]!.project_key, excerpt: x.excerpt_redacted },
    ...ev.slice(1),
  ]);
/** 等长替换:只改第 0 条的 excerpt(sig 不变) */
const excerptEdited = (): FactsWorld =>
  withEvidence((ev) => [{ ...ev[0]!, excerpt: `${ev[0]!.excerpt}(改)` }, ...ev.slice(1)]);
/** 删一条(条数变少) */
const dropped = (): FactsWorld => withEvidence((ev) => ev.slice(1));

describe('evidenceDigestOf(纯函数)', () => {
  it('64 位小写十六进制;同输入同输出', () => {
    const d = evidenceDigestOf([{ sig: 'a', excerpt: 'x' }]);
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(evidenceDigestOf([{ sig: 'a', excerpt: 'x' }])).toBe(d);
  });

  it('属性:与证据书写顺序无关(排列不变)', () => {
    fc.assert(
      fc.property(items, fc.nat(), (xs, k) => {
        const rotated = [...xs.slice(k % xs.length), ...xs.slice(0, k % xs.length)];
        expect(evidenceDigestOf(rotated)).toBe(evidenceDigestOf(xs));
        expect(evidenceDigestOf([...xs].reverse())).toBe(evidenceDigestOf(xs));
      }),
    );
  });

  it('属性:同 sig 不同 excerpt 的排序是全序(二级排序,与书写顺序无关)', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 4 }),
        fc.array(fc.string(), { minLength: 2, maxLength: 5 }),
        (sig, ex) => {
          const xs = ex.map((excerpt) => ({ sig, excerpt }));
          expect(evidenceDigestOf([...xs].reverse())).toBe(evidenceDigestOf(xs));
        },
      ),
    );
  });

  it('属性:改任一条的 sig 或 excerpt、删一条、增一条 → 摘要变', () => {
    fc.assert(
      fc.property(items, item, (xs, extra) => {
        const base = evidenceDigestOf(xs);
        const first = xs[0]!;
        const rest = xs.slice(1);
        const edited = { ...first, excerpt: `${first.excerpt}!` };
        expect(evidenceDigestOf([edited, ...rest])).not.toBe(base);
        expect(evidenceDigestOf([{ ...first, sig: `${first.sig}!` }, ...rest])).not.toBe(base);
        expect(evidenceDigestOf([...xs, extra])).not.toBe(base);
        if (xs.length > 1) expect(evidenceDigestOf(xs.slice(1))).not.toBe(base);
      }),
    );
  });

  it('project_key 不参与摘要(额外字段被忽略)', () => {
    const a = evidenceDigestOf([{ sig: 's', excerpt: 'e', project_key: 'p1' } as never]);
    const b = evidenceDigestOf([{ sig: 's', excerpt: 'e', project_key: 'p2' } as never]);
    expect(a).toBe(b);
  });
});

describe('固定摘要向量(独立于实现算出:python3 json.dumps(indent=2, sort_keys) + sha256)', () => {
  const V = {
    single: '7589a2ffac8f8b91a1ee2d4c11a652232293fdcdcc88282a9fdc928d748a97c5',
    sameSig: 'c208086935c661afcda0e849e646077e31ce89ec32bdc2b7fe5c78239fc7958d',
    units: '1c3e64fc66908acb252600e9ce88294fa7745c0c0a7a77594476f25410b0aece',
    codePointOrder: 'e260f76930c9583b75611072ec0bf25b939f79454ba41cf9b4e638994ba5f55d',
    dup: 'fcc355faa9cf5faf3e9841e2fbe928a88bca20d1b2772d196580b9cc7d04f66f',
    empty: '37517e5f3dc66819f61f5a7bb8ace1921282415f10551d2defa5c3eb0985b570',
  };

  it('单条 / 空列表', () => {
    expect(evidenceDigestOf([{ sig: 'a', excerpt: 'x' }])).toBe(V.single);
    expect(evidenceDigestOf([])).toBe(V.empty);
  });

  it('同 sig 不同 excerpt:按 excerpt 二级排序,与输入顺序无关', () => {
    const a = { sig: 's', excerpt: 'a' };
    const b = { sig: 's', excerpt: 'b' };
    expect(evidenceDigestOf([a, b])).toBe(V.sameSig);
    expect(evidenceDigestOf([b, a])).toBe(V.sameSig);
  });

  it('UTF-16 码元序而非码点序(U+1F600 的首码元 D83D 小于 U+FF5E;码点序则相反)', () => {
    const emoji = { sig: '\u{1F600}', excerpt: '' };
    const wide = { sig: '\uFF5E', excerpt: '' };
    expect(evidenceDigestOf([emoji, wide])).toBe(V.units);
    expect(evidenceDigestOf([wide, emoji])).toBe(V.units);
    expect(V.units).not.toBe(V.codePointOrder);
  });

  it('完全重复条目保留(不去重):与单条摘要不同', () => {
    const x = { sig: 'a', excerpt: 'x' };
    expect(evidenceDigestOf([x, x])).toBe(V.dup);
    expect(V.dup).not.toBe(V.single);
  });
});

describe('evidence_digest_written_at_creation', () => {
  it('newRecord 写入 evidence_sha256,等于对草稿提案证据的重算值', () => {
    const w = makeWorld();
    expect(w.rec.evidence_sha256).toBe(evidenceDigestOf(w.draft.proposal.evidence));
    expect(w.rec.evidence_sha256).toBe(evidenceDigestOf(w.sp.proposal.evidence));
  });

  it('schema:畸形摘要 / 未知键被拒(strict);缺失合法(旧版记录)', () => {
    const w = makeWorld();
    const parse = (o: object): boolean => PersonalLifecycleRecordSchema.safeParse(o).success;
    expect(parse({ ...w.rec, evidence_sha256: 'XYZ' })).toBe(false);
    expect(parse({ ...w.rec, evidence_sha256x: 'a'.repeat(64) })).toBe(false);
    expect(PersonalLifecycleRecordSchema.safeParse(legacyOf(w.rec)).success).toBe(true);
  });

  it('旧版记录与本字段出现之前逐字节相同:无键', () => {
    expect('evidence_sha256' in legacyOf(makeWorld().rec)).toBe(false);
  });
});

describe('evidence_swapped_same_cluster_signature_rejected', () => {
  it('对照:未换证据 → 两个方法都非 null', async () => {
    const w = makeWorld();
    expect(await realOf(w).gateFacts(w.rec, w.wc)).not.toBeNull();
    expect(await realOf(w).promoteFacts(w.rec, w.wc)).not.toBeNull();
  });

  const variants: [string, () => FactsWorld][] = [
    ['等长替换(第 0 条换成库里另一条信号)', swapped],
    ['等长替换(只改第 0 条的 excerpt,sig 不变)', excerptEdited],
    ['删一条(条数变少)', dropped],
  ];
  for (const [name, mk] of variants) {
    it(`${name}:条数 / 签名关系与原证据对照,摘要判 mismatch,gateFacts / promoteFacts 都是 null`, async () => {
      const w = mk();
      const base = makeWorld({ signals: [...DEFAULT_SIGNALS, toolSignal(3, '2026-11-03', 3)] });
      if (name !== '删一条(条数变少)') {
        expect(w.sp.proposal.evidence.length).toBe(base.sp.proposal.evidence.length);
      }
      expect(w.sp.proposal.evidence).not.toEqual(base.sp.proposal.evidence);
      expect(evidenceDigestVerdict(w.rec, w.sp.proposal.evidence)).toBe('mismatch');
      expect(await realOf(w).gateFacts(w.rec, w.wc)).toBeNull();
      expect(await realOf(w).promoteFacts(w.rec, w.wc)).toBeNull();
    });

    it(`${name}:旧版记录(无摘要)读不拒(不卡减影响),growthEvidenceTrusted 为 false`, async () => {
      const w = mk();
      const legacy = legacyOf(w.rec);
      expect(await realOf(w).promoteFacts(legacy, w.wc)).not.toBeNull();
      expect(growthEvidenceTrusted(w.sp, legacy)).toBe(false);
    });
  }
});

describe('record_without_digest_denies_candidate_growth_ops(判据层;汇点接线在 S1-b)', () => {
  it('growthEvidenceTrusted:有摘要且相等 → true;缺失 / 不等 → false', () => {
    const w = makeWorld();
    expect(growthEvidenceTrusted(w.sp, w.rec)).toBe(true);
    expect(growthEvidenceTrusted(w.sp, legacyOf(w.rec))).toBe(false);
    expect(growthEvidenceTrusted(swapped().sp, w.rec)).toBe(false);
  });
});

describe('record_without_digest_still_allows_reduce_events', () => {
  it('旧版记录的 veto / taint 转移照常通过(转移引擎不读摘要)', () => {
    for (const mk of [E.veto, E.taint]) {
      const r = rec('shadow');
      expect(r.evidence_sha256).toBeUndefined();
      expect(isRefusal(transition(r, mk('x1'), ctxFor(r)))).toBe(false);
    }
  });
});

describe('evidence_sha256_preserved_across_transitions', () => {
  it('属性:任一转移后摘要与转移前相同(有 → 同值;无 → 仍无)', () => {
    const digest = fc.option(fc.stringMatching(/^[0-9a-f]{64}$/), { nil: undefined });
    const lifecycle = fc.constantFrom('shadow' as const, 'canary' as const, 'proposed' as const);
    const kind = fc.constantFrom('veto' as const, 'taint' as const);
    fc.assert(
      fc.property(digest, lifecycle, kind, (d, lc, k) => {
        const r = rec(lc, d === undefined ? {} : { evidence_sha256: d });
        const res = transition(r, k === 'veto' ? E.veto('e1') : E.taint('e1'), ctxFor(r));
        expect(isRefusal(res)).toBe(false);
        if (isRefusal(res)) return;
        expect(res.next.evidence_sha256).toBe(d);
        expect('evidence_sha256' in res.next).toBe(d !== undefined);
      }),
    );
  });

  it('新建记录真跑 proposed → canary → 回滚 → rolled_back 全链:每一步摘要不变;无摘要对照全程无键', () => {
    const w = makeWorld();
    const chain = (start: PersonalLifecycleRecord): PersonalLifecycleRecord[] => {
      const out: PersonalLifecycleRecord[] = [start];
      const go = (e: TransitionEvent): void => {
        const cur = out[out.length - 1]!;
        const res = transition(cur, e, ctxFor(cur));
        if (isRefusal(res)) throw new Error(`意外被拒:${JSON.stringify(res)}`);
        out.push(res.next);
      };
      go(E.gatesPassed());
      go(
        E.promote('p1', {
          current_content_sha256: start.content_sha256,
          current_cluster_signature: start.cluster_signature ?? null,
        }),
      );
      go(E.inject('claude'));
      go(E.harm('h', { metric: 'c2' }));
      go(E.advance('injection_disabled', 'a1'));
      go(E.advance('static_removal_pending', 'a2'));
      go(E.advance('rollback_complete', 'a3'));
      go(E.removal('claude'));
      go(E.done());
      return out;
    };
    const r0 = newRecord(w.draft, '2026-11-10T12:00:00.000Z', false);
    const withDigest = chain(r0);
    expect(withDigest.map((r) => r.lifecycle)).toEqual([
      'proposed',
      'shadow',
      'canary',
      'canary',
      'rolling_back',
      'rolling_back',
      'rolling_back',
      'rolling_back',
      'rolling_back',
      'rolled_back',
    ]);
    expect(r0.evidence_sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const r of withDigest) expect(r.evidence_sha256).toBe(r0.evidence_sha256);

    const legacyChain = chain(legacyOf(r0));
    expect(legacyChain.at(-1)?.lifecycle).toBe('rolled_back');
    for (const r of legacyChain) expect('evidence_sha256' in r).toBe(false);
  });
});
