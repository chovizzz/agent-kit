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

/** 把暂存提案的证据换成另一份(同一信号库里的 sig 2 + 3;规则文件不变,聚类签名相同) */
function swapped(): FactsWorld {
  const w = makeWorld({ signals: [...DEFAULT_SIGNALS, toolSignal(3, '2026-11-03', 3)] });
  const ev = w.sp.proposal.evidence;
  const third = w.signals.find((s) => s.sig_id !== ev[0]?.sig && s.sig_id !== ev[1]?.sig);
  if (third === undefined) throw new Error('夹具:需要第三条信号');
  w.sp = {
    ...w.sp,
    proposal: {
      ...w.sp.proposal,
      evidence: [
        ev[1]!,
        { sig: third.sig_id, project_key: ev[0]!.project_key, excerpt: third.excerpt_redacted },
      ],
    },
  };
  return w;
}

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

  it('证据被换(规则文件不变、签名相同)→ gateFacts / promoteFacts 都是 null', async () => {
    const w = swapped();
    expect(evidenceDigestVerdict(w.rec, w.sp.proposal.evidence)).toBe('mismatch');
    expect(await realOf(w).gateFacts(w.rec, w.wc)).toBeNull();
    expect(await realOf(w).promoteFacts(w.rec, w.wc)).toBeNull();
  });

  it('旧版记录(无摘要)遇被换证据:读不拒(不卡减影响),growthEvidenceTrusted 为 false', async () => {
    const w = swapped();
    const legacy = legacyOf(w.rec);
    expect(await realOf(w).promoteFacts(legacy, w.wc)).not.toBeNull();
    expect(growthEvidenceTrusted(w.sp, legacy)).toBe(false);
  });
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

  it('新建记录走完 rollback 链:摘要不变', () => {
    const w = makeWorld();
    const r0 = newRecord(w.draft, '2026-11-10T12:00:00.000Z', false);
    const res = transition(r0, E.veto('e2'), ctxFor(r0));
    expect(isRefusal(res)).toBe(false);
    if (!isRefusal(res)) expect(res.next.evidence_sha256).toBe(r0.evidence_sha256);
  });
});
