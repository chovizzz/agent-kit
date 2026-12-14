/**
 * D2 S1-b R3(W0-43 第 6 条):增影响汇点 `grantCanary` / `stepAdmission` 的**提交前复核**(tmp 写完之后、rename 之前,强制传入的回调)。
 * 真文件系统(临时目录)+ 真回合 / 真 pass(`evaluateGrowth`)+ 真 `makeGrowthRecheck`;假件只有读端口与权威记录 / 凭据(遵守同一契约:读失败 = 抛错或拒绝)。
 * 不变量:任一复核失败 → 目标文件字节不变、tmp 已删、pass 已消耗;全绿 → 写入且 pass 只服务这一次写。
 */
import fc from 'fast-check';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { remove } from '../../../src/io/safe-fs.js';
import { writeRsiFileAtomic } from '../../../src/rsi/canary/atomic-write.js';
import type { IoContext } from '../../../src/io/paths.js';
import {
  grantScope,
  isRecheckReceipt,
  makeGrowthRecheck,
  type RecheckReceipt,
} from '../../../src/rsi/canary/growth-recheck.js';
import {
  grantCanary,
  type CanaryWriterDeps,
  type GrantInput,
} from '../../../src/rsi/canary/canary-writer.js';
import {
  stepAdmission,
  type AdmissionWriterDeps,
} from '../../../src/rsi/canary/admission-write.js';
import type { AgentFacts } from '../../../src/rsi/canary/admission-plan.js';
import type { RevocationRead } from '../../../src/rsi/personal/candidate-ports.js';
import {
  evaluateGrowth,
  isGrowthPass,
  requireGrowth,
  type GrowthOp,
  type GrowthPass,
  type GrowthReaders,
  type GrowthReq,
} from '../../../src/rsi/personal/stage/growth.js';
import { PersonalLockLost, StaleGrowth } from '../../../src/rsi/personal/stage/errors.js';
import { MemStore } from '../personal/w3-fixture.js';
import { rec } from '../personal/transition-fixture.js';
import { STAGE_ALL, cand as candFixture, openBoth, readers } from '../stage/c1-fixture.js';
import {
  BODY,
  CID,
  OTHER_CID,
  POLICY,
  REVOKE,
  SHA,
  T0,
  makeCanaryWorld,
} from '../canary/w5-fixture.js';

const GRANT: GrantInput = {
  candidate_id: CID,
  content_sha256: SHA,
  p_by_agent: { claude: 0.5 },
  agents_inject: ['claude'],
  background_fp: '1'.repeat(16),
  background_fp_ex: '2'.repeat(16),
  policy_fp: POLICY,
};
const FACTS: AgentFacts = {
  hookCanaryInstalled: true,
  shapeVersion: 'claude-1',
  agentVersion: '2.1.0',
  maxUsedGeneration: 0,
};
const ADM_INPUTS = {
  now: new Date(T0),
  autoLoopEffective: true,
  phase: 2,
  autoPaused: false,
  agents: { claude: FACTS, pi: undefined },
  ledger: [],
  markers: () => [],
  postAdmissionMultiMarker: { claude: false, pi: false },
};

interface Rig {
  /** 复核端口的调用记录:签发的回执、收到的候选 */
  spy: { receipts: RecheckReceipt[]; cands: { id: string; content_sha256: string }[] };
  io: IoContext;
  dir: string;
  store: MemStore;
  revs: { value: RevocationRead };
  rd: GrowthReaders;
  round: Awaited<ReturnType<typeof openBoth>>['round'];
  /** 复核回调到达时先执行(模拟「tmp 写完之后、rename 之前」世界变了);可观察 tmp / 目标文件 */
  onGuard: { fn: () => Promise<void> | void };
  asserts: { rsi: () => Promise<void> };
  deps: CanaryWriterDeps;
  adm: AdmissionWriterDeps;
  mint(
    op: GrowthReq['op'],
    candOver?: { id?: string; content_sha256?: string },
  ): Promise<GrowthPass>;
  grant(pass: GrowthPass): ReturnType<typeof grantCanary>;
}

async function rig(over: Partial<GrowthReaders> = {}): Promise<Rig> {
  const w = await makeCanaryWorld('d2b-sink-');
  const world = await openBoth();
  const rd = readers(over);
  const store = new MemStore();
  store.put(rec('canary'));
  const revs: { value: RevocationRead } = { value: { kind: 'ok', lines: [] } };
  const onGuard = { fn: (): Promise<void> | void => undefined };
  const lockHooks = { rsi: async (): Promise<void> => undefined };
  const real = makeGrowthRecheck({
    round: world.round,
    readers: rd,
    readRecord: async (id) => {
      const a = await store.readAll();
      if (a.kind !== 'ok') throw new Error('repo_unreadable');
      return a.value.find((r) => r.id === id) ?? null;
    },
    revoked: async (id, sha) => {
      // 与真读口同一契约:读不出 = 抛错(不是「未撤销」)
      if (revs.value.kind !== 'ok') throw new Error('revocations_unreadable');
      return revs.value.lines.some((l) => l.candidate_id === id && l.content_sha256 === sha);
    },
  });
  const spy: Rig['spy'] = { receipts: [], cands: [] };
  const recheck = {
    grant: async (...a: Parameters<typeof real.grant>) => {
      await onGuard.fn();
      spy.cands.push(a[1]);
      const r = await real.grant(...a);
      spy.receipts.push(r);
      return r;
    },
    admission: async (...a: Parameters<typeof real.admission>) => {
      await onGuard.fn();
      const r = await real.admission(...a);
      spy.receipts.push(r);
      return r;
    },
  };
  const locks = {
    rsi: { assertHeld: () => lockHooks.rsi() },
    personal: { assertHeld: async (): Promise<void> => undefined },
  };
  const deps: CanaryWriterDeps = {
    io: w.io,
    rsiDir: w.rsi,
    locks,
    revocations: { read: async () => revs.value },
    store,
    bodyOf: async () => BODY,
    recheck,
  };
  const adm: AdmissionWriterDeps = { io: w.io, rsiDir: w.rsi, locks, recheck };
  return {
    spy,
    io: w.io,
    dir: w.rsi,
    store,
    revs,
    rd,
    round: world.round,
    onGuard,
    asserts: lockHooks,
    deps,
    adm,
    async mint(op, c = {}) {
      const req: GrowthReq =
        op === 'shadow_to_canary' || op === 'grant' || op === 'deploy_inject'
          ? { op, cand: candFixture({ id: CID, content_sha256: SHA, lifecycle: 'canary', ...c }) }
          : ({ op } as GrowthReq);
      const v = await evaluateGrowth(world.round, req, rd, STAGE_ALL);
      if (!isGrowthPass(v)) throw new Error(`fixture: ${JSON.stringify(v)}`);
      return v;
    },
    grant: (pass) => grantCanary(deps, GRANT, pass),
  };
}

/** pass 已被消耗:**第一次**探测就是 `already_used`(而不是别的原因——别的原因说明探测本身才作废了它) */
const expectConsumed = (pass: GrowthPass, r: Rig, op: GrowthOp): void => {
  let err: unknown;
  try {
    requireGrowth(pass, r.round, op);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(StaleGrowth);
  expect((err as StaleGrowth).reason).toBe('already_used');
};
const GRANT_OP: GrowthOp = { cap: 'grant', cand: { id: CID, content_sha256: SHA } };

const target = (r: Rig): string => path.join(r.dir, 'canary.json');
const tmpOf = (r: Rig): string => `${target(r)}.tmp`;
const bytes = async (p: string): Promise<string | null> => ((await exists(p)) ? readText(p) : null);

describe('grantCanary 提交前复核', () => {
  it('全绿:写入;同一个 pass 再用 = refused(stale:already_used),目标文件字节不变、tmp 已删', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    expect((await r.grant(pass)).kind).toBe('written');
    const first = await bytes(target(r));
    expect(first).not.toBeNull();
    expect(await r.grant(pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:stale:already_used',
    });
    expect(await bytes(target(r))).toBe(first);
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('grant_requires_requireGrowth_before_rename(顺序):复核回调到达时 tmp 已写好、目标文件尚不存在;回调之后才 rename', async () => {
    const r = await rig();
    const seen: { tmp: boolean; target: boolean }[] = [];
    r.onGuard.fn = async () => {
      seen.push({ tmp: await exists(tmpOf(r)), target: await exists(target(r)) });
    };
    expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
    expect(seen).toEqual([{ tmp: true, target: false }]);
    expect(await exists(tmpOf(r))).toBe(false);
  });

  const worlds: [string, (r: Rig) => void, string][] = [
    [
      '外部否决(B / U / 凭据命中)',
      (r) => {
        r.rd = Object.assign(r.rd, {
          externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
        });
      },
      'growth_denied:stale:vetoed',
    ],
    [
      '记录已不是 canary(回滚中)',
      (r) => r.store.put(rec('rolling_back')),
      'growth_denied:candidate_not_canary',
    ],
    [
      '记录内容已变',
      (r) => r.store.put(rec('canary', { content_sha256: 'e'.repeat(64) })),
      'growth_denied:content_changed',
    ],
    ['记录不存在', (r) => r.store.records.clear(), 'growth_denied:candidate_not_canary'],
    [
      '撤销凭据已列出该候选',
      (r) => {
        r.revs.value = { kind: 'ok', lines: [REVOKE(CID, SHA)] };
      },
      'growth_denied:revoked',
    ],
    [
      'purge journal 在场',
      (r) => {
        r.rd = Object.assign(r.rd, {
          purge: async () => ({ capabilityReady: true, journalPresent: true }),
        });
      },
      'growth_denied:purge',
    ],
    [
      '判官读口拒绝',
      (r) => {
        r.rd = Object.assign(r.rd, {
          judge: async () => ({ ok: false as const, code: 'judge_unavailable' as const }),
        });
      },
      'growth_denied:judge_unavailable',
    ],
  ];
  for (const [name, mutate, reason] of worlds) {
    it(`grant_recheck_between_tmp_and_rename_denies:${name} → refused(${reason}),canary.json 不变(无 / 旧字节)、tmp 已删、pass 已消耗`, async () => {
      const r = await rig();
      expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
      const before = await bytes(target(r));
      const pass = await r.mint('grant');
      r.onGuard.fn = () => mutate(r);
      expect(await r.grant(pass)).toEqual({ kind: 'refused', reason });
      expect(await bytes(target(r))).toBe(before);
      expect(await exists(tmpOf(r))).toBe(false);
      expectConsumed(pass, r, GRANT_OP);
    });
  }

  it('pass 绑定:别的 op 的 pass / 别的候选的 pass → refused(stale:op_mismatch);伪造 / null / 拒绝值 → growth_denied(零读写)', async () => {
    const r = await rig();
    const other = await r.mint('deploy_inject');
    expect(await r.grant(other)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:stale:op_mismatch',
    });
    const otherCand = await r.mint('grant', { id: 'ra_ffffffffffff' });
    expect(await r.grant(otherCand)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:stale:op_mismatch',
    });
    const reads = r.store.readAllCount;
    for (const bad of [{ ...(await r.mint('grant')) }, null, { ok: false, code: 'phase' }, 1]) {
      expect(await r.grant(bad as never)).toEqual({ kind: 'refused', reason: 'growth_denied' });
    }
    expect(r.store.readAllCount).toBe(reads);
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('pass_after_gen_change_refused:mint 之后回合内有被包装的写 → 复核 stale:gen_changed,不写', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    await r.round.writeAdapter('candidate_record', async () => undefined)();
    expect(await r.grant(pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:stale:gen_changed',
    });
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('复核端口缺 / 畸形 → refused(growth_denied:recheck_unwired):先于任何读写(不读权威记录、不留 tmp)', async () => {
    for (const bad of [undefined, null, {}, { grant: 1 }, { admission: async () => undefined }]) {
      const r = await rig();
      const pass = await r.mint('grant');
      const reads = r.store.readAllCount;
      const d = { ...r.deps, recheck: bad } as unknown as CanaryWriterDeps;
      expect(await grantCanary(d, GRANT, pass)).toEqual({
        kind: 'refused',
        reason: 'growth_denied:recheck_unwired',
      });
      expect(r.store.readAllCount).toBe(reads);
      expect(await exists(tmpOf(r))).toBe(false);
    }
  });

  it('pass_after_lock_release_refused:复核之后、rename 之前失锁 → 原样抛出(不转成 refused),pass 已消耗、不 rename;不在失锁后删 tmp;下一次持锁的授予先清掉残留 tmp 再写', async () => {
    const r = await rig();
    r.onGuard.fn = () => {
      r.asserts.rsi = async () => {
        throw new RsiLockError('lock_lost');
      };
    };
    await expect(r.grant(await r.mint('grant'))).rejects.toThrow('lock_lost');
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(true);
    r.asserts.rsi = async () => undefined;
    r.onGuard.fn = () => undefined;
    expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('属性:复核时世界变化的任意子集 → 写入当且仅当子集为空;被拒时目标文件字节恒等于拒绝前,tmp 恒已删', async () => {
    const mutations: ((r: Rig) => void)[] = [
      (r) => {
        r.rd = Object.assign(r.rd, {
          externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
        });
      },
      (r) => r.store.put(rec('rolling_back')),
      (r) => {
        r.revs.value = { kind: 'ok', lines: [REVOKE(CID, SHA)] };
      },
      (r) => {
        r.rd = Object.assign(r.rd, {
          purge: async () => ({ capabilityReady: true, journalPresent: true }),
        });
      },
      (r) => {
        r.rd = Object.assign(r.rd, {
          judge: async () => ({ ok: false as const, code: 'judge_unavailable' as const }),
        });
      },
    ];
    await fc.assert(
      fc.asyncProperty(fc.subarray(mutations.map((_, i) => i)), async (subset) => {
        const r = await rig();
        expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
        const before = await bytes(target(r));
        r.onGuard.fn = () => {
          for (const i of subset) mutations[i]!(r);
        };
        const res = await r.grant(await r.mint('grant'));
        expect(res.kind === 'written').toBe(subset.length === 0);
        if (res.kind === 'refused') expect(await bytes(target(r))).toBe(before);
        expect(await exists(tmpOf(r))).toBe(false);
      }),
      { numRuns: 25 },
    );
  });
});

describe('grantCanary 复核回执与候选绑定(评审补强)', () => {
  it('recheck_receipt_required:端口方法存在且正常返回、但没做复核(空实现 / 返回别的 pass 的回执)→ refused(recheck_unverified),不 rename、tmp 已删', async () => {
    const r = await rig();
    expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
    const before = await bytes(target(r));
    const other = await r.mint('grant');
    // 别的 pass 的**未核销**真回执(票据是另一次提交的):必须因绑定不符被拒,而不是因已核销
    const otherTicket = {};
    const realReceipt = await r.deps.recheck.grant(
      other,
      { id: CID, content_sha256: SHA },
      otherTicket,
    );
    for (const noop of [
      async () => undefined,
      async () => ({ kind: 'rechecked' as const }), // 伪造回执:没有登记
      async () => realReceipt, // 别的 pass 的真回执
    ]) {
      const d = {
        ...r.deps,
        recheck: { grant: noop, admission: noop },
      } as unknown as CanaryWriterDeps;
      const pass = await r.mint('grant');
      expect(await grantCanary(d, GRANT, pass)).toEqual({
        kind: 'refused',
        reason: 'growth_denied:recheck_unverified',
      });
      expect(await bytes(target(r))).toBe(before);
      expect(await exists(tmpOf(r))).toBe(false);
    }
  });

  it('候选身份只取一次:带 getter 的输入每次读都换一个值 → 入口快照一次,前置读 / 文档 / 复核用同一个候选(到达复核,且复核收到的 id 等于写下的文档 id)', async () => {
    const r = await rig();
    let n = 0;
    const flip = {
      ...GRANT,
      get candidate_id(): string {
        n++;
        return n === 1 ? CID : 'ra_ffffffffffff';
      },
    };
    const res = await grantCanary(r.deps, flip as GrantInput, await r.mint('grant'));
    expect(res.kind).toBe('written');
    if (res.kind !== 'written') return;
    expect(res.doc.candidate_id).toBe(CID);
    expect(r.spy.cands).toEqual([{ id: CID, content_sha256: SHA }]);
    expect(n).toBe(1);
  });

  it('recheck_receipt_scope_bound:端口误转发(复核了别的候选,回执绑定的是那个候选)→ 同 pass、同票据也 refused(recheck_unverified),不 rename', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    const wrong = async (p: Parameters<typeof r.deps.recheck.grant>[0], _c: unknown, t: object) =>
      r.deps.recheck.grant(p, { id: 'ra_eeeeeeeeeeee', content_sha256: SHA }, t);
    const d = {
      ...r.deps,
      recheck: { grant: wrong, admission: wrong },
    } as unknown as CanaryWriterDeps;
    const res = await grantCanary(d, GRANT, pass);
    // 复核错候选时现读先拒(candidate_not_canary):无论哪条拒绝,都不得写入
    expect(res.kind).toBe('refused');
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_receipt_scope_bound_only:候选校验能通过、只有作用域不同(端口复核了另一个同样合格的 canary 候选,pass / 票据都对)→ refused(recheck_unverified),不 rename、tmp 已删', async () => {
    const r = await rig();
    // 另一个同样合格的候选(权威记录 canary、sha 一致、未撤销),与汇点手里的 CID 只有作用域不同
    const other = makeGrowthRecheck({
      round: r.round,
      readers: r.rd,
      readRecord: async (id) => (id === OTHER_CID ? rec('canary', { id: OTHER_CID }) : null),
      revoked: async () => false,
    });
    const pass = await r.mint('grant', { id: OTHER_CID });
    const forward = async (p: GrowthPass, _c: unknown, t: object) =>
      other.grant(p, { id: OTHER_CID, content_sha256: SHA }, t);
    const d = {
      ...r.deps,
      recheck: { grant: forward, admission: forward },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d, GRANT, pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_receipt_pre_issued_refused:提前为同一个 pass 签发、尚未核销的真回执,在世界变化之后被端口原样返回 → refused(recheck_unverified),目标字节不变、tmp 已删', async () => {
    const r = await rig();
    expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
    const before = await bytes(target(r));
    const pass = await r.mint('grant');
    const early = await r.deps.recheck.grant(pass, { id: CID, content_sha256: SHA }, {});
    // 签发之后世界变化(现读会拒):旧回执若可被首次出示,就绕过了本次提交的现读
    r.rd = Object.assign(r.rd, {
      externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
    });
    const replay = async () => early;
    const d = {
      ...r.deps,
      recheck: { grant: replay, admission: replay },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d, GRANT, pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(await bytes(target(r))).toBe(before);
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_receipt_scope_hash_only:同 id、仅 content_sha256 不同(端口复核了「同 id 另一内容」的合格记录,pass / 票据都对)→ refused(recheck_unverified),不 rename、tmp 已删', async () => {
    const r = await rig();
    const SHA2 = 'b'.repeat(64);
    const other = makeGrowthRecheck({
      round: r.round,
      readers: r.rd,
      readRecord: async (id) =>
        id === CID ? rec('canary', { id: CID, content_sha256: SHA2 }) : null,
      revoked: async () => false,
    });
    const pass = await r.mint('grant', { content_sha256: SHA2 });
    const forward = async (p: GrowthPass, _c: unknown, t: object) =>
      other.grant(p, { id: CID, content_sha256: SHA2 }, t);
    const d = {
      ...r.deps,
      recheck: { grant: forward, admission: forward },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d, GRANT, pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_scope_frozen_before_port:端口改写收到的候选再转发真复核(用另一候选的 pass)→ 汇点按调用前固定的身份验收,不 rename;端口收到的是冻结快照', async () => {
    const r = await rig();
    const other = makeGrowthRecheck({
      round: r.round,
      readers: r.rd,
      readRecord: async (id) => (id === OTHER_CID ? rec('canary', { id: OTHER_CID }) : null),
      revoked: async () => false,
    });
    const passB = await r.mint('grant', { id: OTHER_CID });
    const frozen: boolean[] = [];
    const mutating = async (
      p: GrowthPass,
      c: { id: string; content_sha256: string },
      t: object,
    ) => {
      frozen.push(Object.isFrozen(c));
      try {
        c.id = OTHER_CID; // 冻结快照:改写无效(严格模式抛错,这里吞掉后照原样转发)
      } catch {
        /* expected */
      }
      return other.grant(p, { id: c.id, content_sha256: c.content_sha256 }, t);
    };
    const d = {
      ...r.deps,
      recheck: { grant: mutating, admission: mutating },
    } as unknown as CanaryWriterDeps;
    const res = await grantCanary(d, GRANT, passB);
    expect(res.kind).toBe('refused');
    expect(frozen).toEqual([true]);
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_reads_identity_once:真复核入口对候选的每个字段恰读一次(getter 每次读换值),回执作用域 = 首次读到的身份', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    let idReads = 0;
    let shaReads = 0;
    const flip = {
      get id(): string {
        idReads++;
        return idReads === 1 ? CID : OTHER_CID;
      },
      get content_sha256(): string {
        shaReads++;
        return shaReads === 1 ? SHA : 'b'.repeat(64);
      },
    };
    const ticket = Object.freeze({});
    const receipt = await r.deps.recheck.grant(pass, flip, ticket);
    expect([idReads, shaReads]).toEqual([1, 1]);
    expect(
      isRecheckReceipt(receipt, pass, ticket, grantScope({ id: CID, content_sha256: SHA })),
    ).toBe(true);
  });

  it('复核拒绝之后、清理 tmp 之前失锁 → 失锁原样上抛(不降成 refused),不删 tmp、不 rename', async () => {
    const r = await rig();
    r.onGuard.fn = () => {
      r.rd = Object.assign(r.rd, {
        externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
      });
      let calls = 0;
      r.asserts.rsi = async () => {
        // 复核拒绝之前的断言(含守卫之后的)已走完;拒绝后的第一次断言报告失锁
        calls++;
        if (calls >= 1) throw new RsiLockError('lock_lost');
      };
    };
    await expect(r.grant(await r.mint('grant'))).rejects.toThrow('lock_lost');
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(true);
  });

  it('回执一次性(recheck_receipt_replay_refused):同一个 pass 的旧回执被端口重放 → refused(recheck_unverified),不 rename', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    expect((await r.grant(pass)).kind).toBe('written');
    const first = await bytes(target(r));
    const old = r.spy.receipts[0];
    expect(old).toBeDefined();
    const replay = async () => old;
    const d = {
      ...r.deps,
      recheck: { grant: replay, admission: replay },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d, GRANT, pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(await bytes(target(r))).toBe(first);
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_receipt_pass_bound_only:票据、作用域都对,只有 pass 不同(端口用另一个未用 pass 做了真复核并返回其回执)→ refused(recheck_unverified),不 rename、tmp 已删', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    const donor = await r.mint('grant'); // 同回合、同候选、同样合格;端口用它做真复核,回执绑定 donor
    const forward = async (_p: GrowthPass, c: { id: string; content_sha256: string }, t: object) =>
      r.deps.recheck.grant(donor, c, t);
    const d = {
      ...r.deps,
      recheck: { grant: forward, admission: forward },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d, GRANT, pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('recheck_receipt_single_use_direct:同一回执(同 pass / 同票据 / 同作用域)核对第二次 = false(经汇点无法构造:每次提交的票据都是新的,故直测核对函数)', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    const ticket = Object.freeze({});
    const c = { id: CID, content_sha256: SHA };
    const receipt = await r.deps.recheck.grant(pass, c, ticket);
    const scope = grantScope(c);
    expect(isRecheckReceipt(receipt, pass, ticket, scope)).toBe(true);
    expect(isRecheckReceipt(receipt, pass, ticket, scope)).toBe(false);
  });

  it('recheck_ticket_fresh_per_submission:两次提交拿到的票据不同;用第一次提交的票据为第二个 pass 提前签发的未核销回执,在第二次提交被拒(recheck_unverified)', async () => {
    const r = await rig();
    const c = { id: CID, content_sha256: SHA };
    const seen: object[] = [];
    const spyPort = async (p: GrowthPass, cc: typeof c, t: object) => {
      seen.push(t);
      return r.deps.recheck.grant(p, cc, t);
    };
    const d1 = {
      ...r.deps,
      recheck: { grant: spyPort, admission: spyPort },
    } as unknown as CanaryWriterDeps;
    expect((await grantCanary(d1, GRANT, await r.mint('grant'))).kind).toBe('written');
    const before = await bytes(target(r));
    expect(seen).toHaveLength(1);
    const pass2 = await r.mint('grant');
    // 用第一次提交的票据提前签发(未核销)的真回执;之后世界变化(现读会拒)
    const early = await r.deps.recheck.grant(pass2, c, seen[0] as object);
    r.rd = Object.assign(r.rd, {
      externalVeto: async () => ({ vetoed: true as const, why: 'marker' as const }),
    });
    const replay = async (_p: GrowthPass, _c: typeof c, t: object) => {
      seen.push(t);
      return early;
    };
    const d2 = {
      ...r.deps,
      recheck: { grant: replay, admission: replay },
    } as unknown as CanaryWriterDeps;
    expect(await grantCanary(d2, GRANT, pass2)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unverified',
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(await bytes(target(r))).toBe(before);
    expect(await exists(tmpOf(r))).toBe(false);
  });

  it('撤销凭据在复核时变得不可读 → refused(recheck_unreadable),不放行;目标字节不变、tmp 已删、pass 已消耗', async () => {
    const r = await rig();
    expect((await r.grant(await r.mint('grant'))).kind).toBe('written');
    const before = await bytes(target(r));
    const pass = await r.mint('grant');
    r.onGuard.fn = () => {
      r.revs.value = { kind: 'invalid', why: 'x' } as unknown as RevocationRead;
    };
    expect(await r.grant(pass)).toEqual({
      kind: 'refused',
      reason: 'growth_denied:recheck_unreadable',
    });
    expect(await bytes(target(r))).toBe(before);
    expect(await exists(tmpOf(r))).toBe(false);
    expectConsumed(pass, r, GRANT_OP);
  });

  it('撤销读口返回非布尔(undefined / null / 字符串 / 0)→ recheck_unreadable(不是「未撤销」);true → revoked;false 才继续', async () => {
    for (const [v, code] of [
      [undefined, 'recheck_unreadable'],
      [null, 'recheck_unreadable'],
      ['no', 'recheck_unreadable'],
      [0, 'recheck_unreadable'],
      [true, 'revoked'],
    ] as const) {
      const w = await openBoth();
      const rd = readers();
      const re = makeGrowthRecheck({
        round: w.round,
        readers: rd,
        readRecord: async () => rec('canary'),
        revoked: async () => v as never,
      });
      const v1 = await evaluateGrowth(
        w.round,
        { op: 'grant', cand: candFixture({ id: CID, content_sha256: SHA, lifecycle: 'canary' }) },
        rd,
        STAGE_ALL,
      );
      if (!isGrowthPass(v1)) throw new Error('fixture');
      // 票据:与 writeRsiFileAtomic 每次提交新建的同形(冻结空对象);复核只要求它是对象
      const ticket = Object.freeze({});
      await expect(re.grant(v1, { id: CID, content_sha256: SHA }, ticket)).rejects.toMatchObject({
        code,
      });
    }
  });

  it('复核读口抛个人失锁 → 原样抛出(不转成 refused),pass 已作废;tmp 不在失锁后删(残留由下一个持锁写者清理)', async () => {
    const r = await rig();
    const pass = await r.mint('grant');
    r.rd = Object.assign(r.rd, {
      purge: async () => {
        throw new PersonalLockLost();
      },
    });
    await expect(r.grant(pass)).rejects.toBeInstanceOf(PersonalLockLost);
    expect(await bytes(target(r))).toBeNull();
    expect(await exists(tmpOf(r))).toBe(true);
    expectConsumed(pass, r, GRANT_OP);
  });
});

describe('stepAdmission 提交前复核(admissionBeforeRename:无候选、无判官)', () => {
  const admFile = (r: Rig): string => path.join(r.dir, 'canary-admission.json');

  it('全绿:写入;复核回调到达时 tmp 已写好、目标文件尚不存在;同一 pass 真走第二次写路径 = blocked(growth_denied:stale:already_used)', async () => {
    const r = await rig();
    const seen: { tmp: boolean; target: boolean }[] = [];
    r.onGuard.fn = async () => {
      seen.push({ tmp: await exists(`${admFile(r)}.tmp`), target: await exists(admFile(r)) });
    };
    const pass = await r.mint('admission');
    expect((await stepAdmission(r.adm, ADM_INPUTS, pass)).kind).toBe('written');
    expect(seen).toEqual([{ tmp: true, target: false }]);
    const first = await bytes(admFile(r));
    expectConsumed(pass, r, { cap: 'admission' });
    // 第二次真走写路径:删掉准入文件使计划再次有变化,用同一个 pass → 复核拒绝(already_used),文件仍不存在、tmp 已删
    await remove(r.io, admFile(r));
    expect(await stepAdmission(r.adm, ADM_INPUTS, pass)).toEqual({
      kind: 'blocked',
      why: 'growth_denied:stale:already_used',
    });
    expect(await exists(admFile(r))).toBe(false);
    expect(await exists(`${admFile(r)}.tmp`)).toBe(false);
    expect(first).not.toBeNull();
  });

  const worlds: [string, (r: Rig) => void, string][] = [
    [
      '外部否决',
      (r) => {
        r.rd = Object.assign(r.rd, {
          externalVeto: async () => ({ vetoed: true as const, why: 'auto_pause' as const }),
        });
      },
      'growth_denied:stale:vetoed',
    ],
    [
      'purge journal 在场',
      (r) => {
        r.rd = Object.assign(r.rd, {
          purge: async () => ({ capabilityReady: true, journalPresent: true }),
        });
      },
      'growth_denied:purge',
    ],
  ];
  for (const [name, mutate, why] of worlds) {
    it(`admission_recheck_between_tmp_and_rename_denies:${name} → blocked(${why}),文件不存在、tmp 已删、pass 已消耗`, async () => {
      const r = await rig();
      const pass = await r.mint('admission');
      r.onGuard.fn = () => mutate(r);
      expect(await stepAdmission(r.adm, ADM_INPUTS, pass)).toEqual({ kind: 'blocked', why });
      expect(await exists(admFile(r))).toBe(false);
      expect(await exists(`${admFile(r)}.tmp`)).toBe(false);
      expectConsumed(pass, r, { cap: 'admission' });
    });
  }

  it('admission_receipt_required:端口方法存在且正常返回、但没有有效回执(空实现 / 伪造 / 同 pass 旧票据的真回执)→ blocked(growth_denied:recheck_unverified),不 rename、无 tmp', async () => {
    const r = await rig();
    const pass = await r.mint('admission');
    // 同一个 pass 的未核销真回执,票据是更早的一次提交的
    const old = await r.adm.recheck.admission(pass, {});
    for (const bad of [
      async () => undefined,
      async () => ({ kind: 'rechecked' as const }), // 伪造:没有登记
      async () => old, // 旧票据的真回执
    ]) {
      const d = {
        ...r.adm,
        recheck: { grant: bad, admission: bad },
      } as unknown as AdmissionWriterDeps;
      expect(await stepAdmission(d, ADM_INPUTS, pass)).toEqual({
        kind: 'blocked',
        why: 'growth_denied:recheck_unverified',
      });
      expect(await exists(admFile(r))).toBe(false);
      expect(await exists(`${admFile(r)}.tmp`)).toBe(false);
    }
  });

  it('别的 op 的 pass(grant)→ blocked(stale:op_mismatch);复核端口缺 → blocked(recheck_unwired),零写', async () => {
    const r = await rig();
    expect(await stepAdmission(r.adm, ADM_INPUTS, await r.mint('grant'))).toEqual({
      kind: 'blocked',
      why: 'growth_denied:stale:op_mismatch',
    });
    const d = { ...r.adm, recheck: undefined } as unknown as AdmissionWriterDeps;
    expect(await stepAdmission(d, ADM_INPUTS, await r.mint('admission'))).toEqual({
      kind: 'blocked',
      why: 'growth_denied:recheck_unwired',
    });
    expect(await exists(admFile(r))).toBe(false);
    expect(await exists(`${admFile(r)}.tmp`)).toBe(false);
  });
});

// 编译期:复核端口是 deps 的必填字段(漏接 = 类型错误)
// @ts-expect-error recheck 必填
const _missing: CanaryWriterDeps = {
  io: null as never,
  rsiDir: '',
  locks: null as never,
  revocations: null as never,
  store: null as never,
  bodyOf: null as never,
};
void _missing;

describe('writeRsiFileAtomic:beforeRename 传了但不是函数 → 运行期 fail-closed(在任何写之前)', () => {
  it('非函数(字符串 / null / 0 / 对象 / false)→ TypeError(before_rename_not_a_function);无 tmp、无目标文件;缺省(undefined)仍是无复核', async () => {
    for (const bad of ['nope', null, 0, {}, false]) {
      const r = await rig();
      const dest = path.join(r.dir, 'plain.json');
      await expect(
        writeRsiFileAtomic(r.io, r.dir, 'plain.json', 'x', [], bad as never),
      ).rejects.toThrow('before_rename_not_a_function');
      expect(await exists(dest)).toBe(false);
      expect(await exists(`${dest}.tmp`)).toBe(false);
    }
    const r = await rig();
    await writeRsiFileAtomic(r.io, r.dir, 'plain.json', 'x', []);
    expect(await bytes(path.join(r.dir, 'plain.json'))).toBe('x');
  });
});
