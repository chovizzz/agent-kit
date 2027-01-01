/**
 * KW6 6r1 真语料远端发布(CONTRACT §20.13 第 11 条 RC01–RC10、RC06b、RC13–RC16;§20.13a A–E),`remote-mem` 上跑公共编排。
 * 世界按 §20.13a E 装配(见 `real-env.ts`):独立封存 → 库入口登记 → 新发布实例只经 `loadPass` / 事后引用 / `openSealed` 取输入。
 * 断言先把结局收成纯数据。负例按失败阶段断言:连接前 → 零连接零版本内容写;首次上传前 → 零版本内容写;上传中 → 零提交、指针不变。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRemotePublisher, remoteGates, remotePull } from '../../src/remote/orchestrate.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import type { Manifest } from '../../src/ports/types.js';
import { sourcesCurrencySha256 } from '../../src/realcorpus/currency-pin.js';
import { KwError } from '../../src/ports/errors.js';
import { utf8 } from '../../src/util/hash.js';
import { makeBudgetEnv, type BudgetEnv } from '../helpers/budget-env.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { MemFs } from '../helpers/mem-fs.js';
import { RemoteMem, storageApproval } from '../helpers/remote-mem.js';
import { MARKER, SAMPLE_A } from '../leak/env.js';
import { h64 } from '../registry/env.js';
import {
  CAPTURE_ROOTS,
  CRED,
  DATA,
  PENDING,
  REGR,
  RUN,
  SEAL_DIR,
  VOID,
  realWorld,
  type RealWorld,
} from './real-env.js';

const gate = (reason: string) => ({ ok: false, code: 'E_REMOTE_REAL_GATE', reason });
const voidReason = (w: RealWorld): unknown =>
  w.fs.exists(VOID) ? (JSON.parse(w.fs.text(VOID)) as { reason: string }).reason : null;
/** 远端零版本内容写、零提交、指针不变(为 null)。 */
const untouched = (w: RealWorld) => ({
  objects: w.mem.objects.size,
  writePrefix: w.mem.calls.filter((c) => c === 'writePrefix').length,
  commits: w.mem.calls.filter((c) => c === 'commit').length,
  pointer: w.mem.view().pointer,
  locksHeld: w.locks.held,
});
const UNTOUCHED = { objects: 0, writePrefix: 0, commits: 0, pointer: null, locksHeld: 0 };

describe('RC14 正向(M-RC-POSITIVE)', () => {
  it('独立封存 → 三次合格 eval → 新实例 kw publish:远端字节恰等于封存集合、指针前进、不同步镜像、pull 可读', async () => {
    const w = await realWorld();
    const r = await outcome(w.publish());
    expect(r).toEqual({ ok: true, code: undefined, reason: undefined });
    const out = await w.publish().catch(() => null); // 第二次是空操作(RC15 另测)
    expect(out).toMatchObject({ kind: 'noop', mirror: 'not_synced' });
    const id = w.rendered.release.release_id;
    // 远端字节 = 封存的暂存集合(除 pending.json)
    const want: Record<string, string> = {};
    for (const rel of w.fs.walk(PENDING))
      if (!rel.endsWith('/') && rel !== 'pending.json') want[rel] = w.fs.text(`${PENDING}/${rel}`);
    expect(w.mem.files(id)).toEqual(want);
    expect(w.mem.view().pointer?.release_id).toBe(id);
    expect(w.mem.view().history.map((a) => a.release_id)).toEqual([id]);
    // build_id 与构建同源;预算收尾一次
    expect(w.budget.closed).toEqual([{ id: realBuildId(h64('quota'), RUN), outcome: 'published' }]);
    // 不写作废记录;锁已释放
    expect([w.fs.exists(VOID), w.locks.held, w.locks.taken]).toEqual([false, 0, 2]);
    // pull(另一台机器的镜像)可读
    const fs = new MemFs();
    let n = 0;
    const env = {
      clock: { now: () => new Date('2026-06-01T09:00:00Z') },
      host: 'h',
      pid: 700,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `m${n++}`,
      lockTimeoutMs: 50,
    };
    const pulled = await outcome(
      remotePull({
        ...w.deps(),
        pull: { mirror: { ...env, fs, root: '/m/store' }, stateDir: '/m/data/state', lock: env },
      }),
    );
    expect(pulled.ok).toBe(true);
    expect(JSON.parse(fs.readText('/m/store/current'))).toMatchObject({ release_id: id });
  });

  it('发布结果:kind=published、mirror=not_synced(§20.13a C)', async () => {
    const w = await realWorld();
    const out = await w.publish().catch(() => null);
    expect(out).toEqual({
      kind: 'published',
      release_id: w.rendered.release.release_id,
      mirror: 'not_synced',
    });
  });
});

describe('发布阶段的 E_BACKEND_IO(真语料编排)', () => {
  it('错误带 release_id 与封闭枚举的 reason', async () => {
    const w = await realWorld();
    const err = await w
      .publish({
        proc: { onPut: () => Promise.reject(new KwError('E_BACKEND_IO', { reason: 'timeout' })) },
      })
      .then(
        () => null,
        (e: unknown) => e as KwError,
      );
    expect(err?.code).toBe('E_BACKEND_IO');
    expect(err?.detail).toEqual({ release_id: w.rendered.release.release_id, reason: 'timeout' });
  });
});

describe('M-RC-SCAN-CAP-WIRE:真语料类别的公共编排只收上传扫描签发物', () => {
  it('绕过 publishReal 直接交未扫描的版本 -> aborted E_INTERNAL,零版本内容写', async () => {
    const w = await realWorld();
    const snap = await w.e.snap(1);
    const out = await createRemotePublisher({ ...w.deps(), fs: w.e.mem, budget: w.budget })
      .publish({
        rendered: w.rendered,
        snapshotDir: snap.dir,
        buildId: 'b-cap-1',
        incomplete: false,
        backend: 'ssh',
        base: null,
      })
      .catch(() => null);
    expect(out).toEqual({
      kind: 'aborted',
      release_id: w.rendered.release.release_id,
      code: 'E_INTERNAL',
    });
    expect([w.mem.objects.size, w.mem.calls.includes('commit')]).toEqual([0, false]);
  });
});

describe('RC15 幂等(M-RC-IDEMPOTENT)', () => {
  it('同一版本重跑 -> 成功空操作:零版本内容写、不收尾预算', async () => {
    const w = await realWorld();
    expect((await outcome(w.publish())).ok).toBe(true);
    const before = { objects: w.mem.objects.size, closed: w.budget.closed.length };
    const calls0 = w.mem.calls.length;
    const out = await w.publish().catch(() => null);
    expect(out).toMatchObject({ kind: 'noop' });
    expect({ objects: w.mem.objects.size, closed: w.budget.closed.length }).toEqual(before);
    expect(w.mem.calls.slice(calls0).filter((c) => c === 'writePrefix' || c === 'commit')).toEqual(
      [],
    );
  });

  it('提交响应丢失:按历史仲裁,再跑为空操作,不产生第二个版本', async () => {
    const w = await realWorld();
    // 提交调用之后的一切端口调用都失败(响应丢失 / 进程失联)
    const r1 = await outcome(w.publish({ proc: { alive: () => !w.mem.calls.includes('commit') } }));
    expect(r1.ok).toBe(false);
    expect(w.mem.view().history.length).toBe(1);
    const out = await w.publish().catch(() => null);
    expect(out).toMatchObject({ kind: 'noop' });
    expect(w.mem.view().history.length).toBe(1);
  });
});

describe('预算收尾用生产账本(§20.13a 实现落细 11)', () => {
  const BID = realBuildId(h64('quota'), RUN);
  const closes = (b: BudgetEnv) =>
    replayText(b.mem.readText(b.ledgerPath)).state.rows.flatMap((r) =>
      r.t === 'build_close' && r.build_id === BID ? [r.outcome] : [],
    );
  const req = (call_id: string) => ({
    build_id: BID,
    call_id,
    attempt: 1,
    purpose: 'extract' as const,
    input_upper: 100,
    output_cap: 50,
  });
  /** 构建期:同一 build_id 开账、预留(settle = 是否结算);暂存路径不收尾。 */
  async function built(settle: boolean): Promise<BudgetEnv> {
    const b = makeBudgetEnv();
    await b.gate.openBuild(BID);
    const r = await b.gate.reserve(req('c1'));
    expect(r.kind).toBe('reserved');
    if (r.kind === 'reserved' && settle) await b.gate.settle(r, { kind: 'aborted' });
    expect(closes(b)).toEqual([]);
    return b;
  }

  it('发布:PRECHECK 封口、提交后 published;同一版本再跑空操作不收尾;新进程重放后 reserve 拒', async () => {
    const w = await realWorld();
    const b = await built(true);
    expect(await outcome(w.publish({ budget: b.gate }))).toEqual({
      ok: true,
      code: undefined,
      reason: undefined,
    });
    expect(closes(b)).toEqual(['sealed', 'published']);
    const out = await w.publish({ budget: b.gate }).catch(() => null);
    expect(out).toMatchObject({ kind: 'noop' });
    expect(closes(b)).toEqual(['sealed', 'published']);
    const next = makeBudgetEnv({ mem: b.mem, pid: 101, clock: b.clock });
    expect(await next.gate.reserve(req('c2'))).toEqual({ kind: 'denied', layer: 'sealed' });
  });

  it('首次发布在写入前失败(failed)后重跑成功:同一 build_id 第二次收尾 published 被生产账本接受', async () => {
    const w = await realWorld();
    const b = await built(true);
    const r1 = await outcome(
      w.publish({
        budget: b.gate,
        proc: {
          onPut: async () => {
            throw new Error('link down');
          },
        },
      }),
    );
    expect([r1.ok, w.mem.objects.size, w.mem.view().pointer]).toEqual([false, 0, null]);
    expect(closes(b)).toEqual(['sealed', 'failed']);
    expect((await outcome(w.publish({ budget: b.gate }))).ok).toBe(true);
    expect(w.mem.view().pointer?.release_id).toBe(w.rendered.release.release_id);
    expect(closes(b)).toEqual(['sealed', 'failed', 'published']);
    // 账本整体可重放(重复 build_close 不是损坏)
    const next = makeBudgetEnv({ mem: b.mem, pid: 102, clock: b.clock });
    expect(await next.gate.reserve(req('c3'))).toEqual({ kind: 'denied', layer: 'sealed' });
  });

  it('构建留有未结算预留 -> E_BUDGET_VETO,零版本内容写;已收尾后重跑否决不失效', async () => {
    const w = await realWorld();
    const b = await built(false);
    const got = [];
    for (let i = 0; i < 2; i++) {
      const r = await outcome(w.publish({ budget: b.gate }));
      got.push([r.code, w.mem.objects.size, w.mem.calls.includes('commit')]);
    }
    expect(got).toEqual([
      ['E_BUDGET_VETO', 0, false],
      ['E_BUDGET_VETO', 0, false],
    ]);
    expect(closes(b)).toEqual(['sealed', 'vetoed', 'vetoed']);
  });
});

describe('RC01 开门表(M-RC-OPEN-TABLE-LIB)与类别配置', () => {
  it('后端不在真语料开门表 -> real_corpus;零连接、不取锁、零读登记', async () => {
    const w = await realWorld();
    const r = await outcome(w.publish({ realOpenBackends: [] }));
    expect(r).toEqual({ ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: 'real_corpus' });
    expect([w.mem.calls, w.locks.taken]).toEqual([[], 0]);
  });
  it('后端开门表先于真语料表;配置类别不是 real -> corpus_class', async () => {
    const w = await realWorld();
    expect(await outcome(w.publish({ openBackends: ['local'] }))).toEqual({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      reason: undefined,
    });
    const cfg = {
      project: { name: 'demo', corpus: 'fixture' as const },
      allowCategories: ['docs'],
      approvals: [storageApproval()],
      approvalId: 'st-1',
    };
    expect(await outcome(w.publish({ cfg }))).toEqual({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      reason: 'corpus_class',
    });
    expect([w.mem.calls, w.locks.taken]).toEqual([[], 0]);
  });
});

describe('RC03 类别(M-RC-CLASS-SNAPSHOT-CONFIG / 归属类别)', () => {
  it('fixture 目标发真语料 -> corpus_class,零版本内容写', async () => {
    const w = await realWorld({ mem: new RemoteMem({ corpusClass: 'fixture' }) });
    expect(await outcome(w.publish())).toEqual({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      reason: 'corpus_class',
    });
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('owner 缺类别键 -> 拒,零版本内容写', async () => {
    const w = await realWorld({ mem: new RemoteMem({ corpusClass: null }) });
    const r = await outcome(w.publish());
    expect(r.ok).toBe(false);
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('快照类别 != 配置类别 -> corpus_class(开门后仍拒;合成配置 + 真快照仍先报 real_corpus)', () => {
    const mem = new RemoteMem({ corpusClass: 'real' });
    const base = {
      backend: mem.backend(),
      openBackends: ['ssh'],
      clock: { now: () => new Date('2026-06-01T08:00:00Z') },
    };
    const cfgOf = (corpus: 'fixture' | 'real') => ({
      project: { name: 'demo', corpus },
      allowCategories: ['docs'],
      approvals: [storageApproval()],
      approvalId: 'st-1',
    });
    const run = (corpus: 'fixture' | 'real', snap: 'fixture' | 'real', open: string[]) => {
      try {
        remoteGates({ ...base, cfg: cfgOf(corpus), realOpenBackends: open }).beforeConnect({
          corpus: snap,
        } as Manifest);
        return 'ok';
      } catch (e) {
        return (e as { detail?: { reason?: string } }).detail?.reason ?? 'error';
      }
    };
    expect([
      run('real', 'fixture', ['ssh']),
      run('fixture', 'real', ['ssh']),
      run('fixture', 'real', []),
      run('real', 'real', ['ssh']),
      run('fixture', 'fixture', []),
    ]).toEqual(['corpus_class', 'corpus_class', 'real_corpus', 'ok', 'ok']);
    expect(mem.calls).toEqual([]);
  });
});

describe('RC04 审批(M-RC-APPR-REQUIRED / M-RC-APPR-EACH-WRITE)', () => {
  const cfgWith = (approvals: unknown[]) => ({
    project: { name: 'demo', corpus: 'real' as const },
    allowCategories: ['docs'],
    approvals: approvals as never,
    approvalId: 'st-1',
  });
  it('缺 / 过期 / 换目标 / 用途 export -> E_APPROVAL_*,零连接', async () => {
    const cases: Array<[string, unknown[], string | null]> = [
      ['missing', [], null],
      ['target', [storageApproval({ endpoint: 'ssh://other.example.invalid:22/srv' })], null],
      ['purpose', [storageApproval({ purpose: 'export' })], null],
      ['expired', [storageApproval()], '2026-08-01T00:00:00Z'],
    ];
    const got: Record<string, unknown> = {};
    for (const [name, approvals, now] of cases) {
      const w = await realWorld();
      if (now !== null) w.setNow(now);
      const r = await outcome(w.publish({ cfg: cfgWith(approvals) }));
      got[name] = { code: r.code, calls: w.mem.calls, void: w.fs.exists(VOID) };
    }
    expect(got).toEqual({
      missing: { code: 'E_APPROVAL_MISSING', calls: [], void: false },
      target: { code: 'E_APPROVAL_DESTINATION', calls: [], void: false },
      purpose: { code: 'E_APPROVAL_DESTINATION', calls: [], void: false },
      expired: { code: 'E_APPROVAL_DESTINATION', calls: [], void: false },
    });
  });
  it('审批在第一个对象写后到期 -> 其后新增写调用数为 0、不提交、指针不变', async () => {
    const w = await realWorld();
    const r = await outcome(
      w.publish({
        proc: {
          onPut: async (k) => {
            if (k === 1) w.setNow('2026-08-01T00:00:00Z');
          },
        },
      }),
    );
    expect(r).toEqual({ ok: false, code: 'E_APPROVAL_DESTINATION', reason: undefined });
    expect([w.mem.objects.size, w.mem.calls.includes('commit'), w.mem.view().pointer]).toEqual([
      1,
      false,
      null,
    ]);
  });
});

describe('RC05 grant(M-RC-GRANT / M-RC-LOCK-EXACT)', () => {
  it('重验失败 / grant 摘要 / 锁摘要 / 缺登记根钉住 / 钉住不符 / 锁多少改一文件 -> grant,零连接', async () => {
    const w = await realWorld();
    const g = w.grantFacts();
    const first = g.lock_files.keys().next().value as string;
    const extra = new Map(g.lock_files);
    extra.set('docs/extra.md', h64('x'));
    const fewer = new Map(g.lock_files);
    fewer.delete(first);
    const changed = new Map(g.lock_files);
    changed.set(first, h64('changed'));
    const variants: Record<string, () => Promise<typeof g>> = {
      throws: async () => {
        throw new Error('regrant');
      },
      grant_sha: async () => ({ ...g, grant_sha256: h64('other-grant') }),
      lock_sha: async () => ({ ...g, corpus_lock_sha256: h64('other-lock') }),
      pin_missing: async () => ({ ...g, registry_root_sha256: null }),
      pin_other: async () => ({ ...g, registry_root_sha256: h64('/reg2') }),
      lock_extra: async () => ({ ...g, lock_files: extra }),
      lock_fewer: async () => ({ ...g, lock_files: fewer }),
      lock_changed: async () => ({ ...g, lock_files: changed }),
    };
    const got: Record<string, unknown> = {};
    for (const [k, verify] of Object.entries(variants))
      got[k] = await outcome(w.publish({ grant: { verify } }));
    for (const k of Object.keys(variants)) expect([k, got[k]]).toEqual([k, gate('grant')]);
    expect(untouched(w)).toEqual(UNTOUCHED);
    expect(w.mem.calls).toEqual([]);
  });
});

describe('来源口径核对(§24 第 21 条,M-CUR-PUBLISH-PIN)', () => {
  type Facts = ReturnType<RealWorld['grantFacts']>;
  /** 用给定的依据发布一次;`undefined` = 组合根没有给出依据(整个键都没有)。 */
  const publish = (w: RealWorld, pin: string | null | undefined) =>
    outcome(
      w.publish({
        grant: {
          verify: async () => {
            const { sources_currency_sha256: _drop, ...rest } = w.grantFacts();
            void _drop;
            return (pin === undefined ? rest : { ...rest, sources_currency_sha256: pin }) as Facts;
          },
        },
      }),
    );
  const pinOf = (w: RealWorld, currency?: 'explicit') =>
    sourcesCurrencySha256(
      w.manifest.sources.map((s) => (currency === undefined ? s : { ...s, currency })),
    );

  it('含 stated 的快照:没给依据 / 记录缺键 / 摘要不符 -> sources_currency,零连接零写;相符 -> 发布', async () => {
    const w = await realWorld({ currency: 'stated' });
    expect(w.manifest.sources.map((s) => s.currency)).toEqual(['stated']);
    const got: unknown[] = [];
    for (const pin of [undefined, null, pinOf(w, 'explicit'), h64('other'), 'not-hex'])
      got.push(await publish(w, pin));
    expect(got).toEqual(Array.from({ length: 5 }, () => gate('sources_currency')));
    expect(untouched(w)).toEqual(UNTOUCHED);
    expect(w.mem.calls).toEqual([]);
    expect(await publish(w, pinOf(w))).toMatchObject({ ok: true });
    expect(w.mem.view().pointer?.release_id).toBe(w.rendered.release.release_id);
  });
  it('全部 explicit 的快照:没给依据 / 记录带着别的摘要 -> 拒;缺键或相符 -> 发布', async () => {
    const w = await realWorld();
    expect(await publish(w, undefined)).toEqual(gate('sources_currency'));
    expect(await publish(w, h64('other'))).toEqual(gate('sources_currency'));
    expect(untouched(w)).toEqual(UNTOUCHED);
    expect(w.mem.calls).toEqual([]);
    expect(await publish(w, null)).toMatchObject({ ok: true });
    const pinned = await realWorld();
    expect(await publish(pinned, pinOf(pinned))).toMatchObject({ ok: true });
  });
});

describe('RC06 封存(M-RC-SEALED-ONLY / M-RC-REF-AUTH)', () => {
  it('PASS 记录缺失 -> not_sealed;不写作废', async () => {
    const w = await realWorld();
    w.fs.remove(`${SEAL_DIR}/pass.json`);
    expect(await outcome(w.publish())).toEqual(gate('not_sealed'));
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('已有作废记录 -> not_sealed;作废记录原样', async () => {
    const w = await realWorld();
    w.fs.writeFile(VOID, 'pre-existing');
    expect(await outcome(w.publish())).toEqual(gate('not_sealed'));
    expect(w.fs.text(VOID)).toBe('pre-existing');
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('封存后 pending 被改 -> not_sealed,写作废(prefix_changed);再跑仍 not_sealed', async () => {
    const w = await realWorld();
    const p = `${PENDING}/pending.json`;
    const b = Buffer.from(w.fs.bytes(p));
    b[b.length - 2] = (b[b.length - 2] as number) ^ 0x01;
    w.fs.overwrite(p, b);
    expect(await outcome(w.publish())).toEqual(gate('not_sealed'));
    expect(voidReason(w)).toBe('prefix_changed');
    expect(await outcome(w.publish())).toEqual(gate('not_sealed'));
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('采集根不按固定布局(运行目录权限 / 根缺失 / 根换类型)-> not_sealed,不写作废', async () => {
    const got: string[] = [];
    for (const mut of [
      (w: RealWorld) => w.fs.setMode(`/cap/${RUN}`, 0o755),
      (w: RealWorld) => w.fs.setMode(CAPTURE_ROOTS.proc_stdout, 0o644),
      (w: RealWorld) => w.fs.remove(CAPTURE_ROOTS.pr_draft),
    ]) {
      const w = await realWorld();
      mut(w);
      const r = await outcome(w.publish());
      got.push(`${String(r.reason)}:${String(w.fs.exists(VOID))}`);
    }
    expect(got).toEqual(['not_sealed:false', 'not_sealed:false', 'not_sealed:false']);
  });
  it('--external-out 与封存时的根不符 -> not_sealed(coverage_mismatch,不写作废)', async () => {
    const w = await realWorld();
    w.fs.mkdirp('/w/out2');
    expect(await outcome(w.publish({}, { external_out: '/w/out2' }))).toEqual(gate('not_sealed'));
    expect(w.fs.exists(VOID)).toBe(false);
  });
});

describe('RC06b 登记链与身份(M-RC-BUILD-RECORD / M-RC-BUILD-SEAL-BIND / M-RC-IDENTITY)', () => {
  it('缺 start / 缺 result / 缺 scan / 运行判定 fail -> build_record(封存 PASS 不等于运行 PASS)', async () => {
    const got: Record<string, unknown> = {};
    for (const build of ['none', 'start', 'result'] as const) {
      const w = await realWorld({ build });
      got[build] = await outcome(w.publish());
      expect(untouched(w)).toEqual(UNTOUCHED);
    }
    const w = await realWorld({ buildOutcome: { staged: true, failed_ratio_ok: false } });
    got['failed_ratio'] = await outcome(w.publish());
    expect(got).toEqual({
      none: gate('build_record'),
      start: gate('build_record'),
      result: gate('build_record'),
      failed_ratio: gate('build_record'),
    });
  });
  it('scan 指向别的封存 / 换登记根 / 跨 run 借封存 -> build_record', async () => {
    const w = await realWorld();
    w.fs.mkdirp('/reg2', 0o700);
    const got = [
      await outcome(w.publish({}, { seal_id: h64('other-seal').slice(0, 32) })),
      await outcome(w.publish({}, { registry_root: '/reg2' })),
      await outcome(w.publish({}, { run_id: 'run-b2' })),
    ];
    expect(got).toEqual([gate('build_record'), gate('build_record'), gate('build_record')]);
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('pending.run_id 与旗标不同(封存 / 登记的 run_id 与旗标相同、pending 摘要相符)-> identity,零版本内容写', async () => {
    const w = await realWorld({ editPending: (p) => ({ ...p, run_id: 'run-b2' }) });
    expect(await outcome(w.publish())).toEqual(gate('identity'));
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('跨目标复用 pending -> identity,零版本内容写', async () => {
    const w = await realWorld();
    const other = new RemoteMem({ targetId: 'mem:other', corpusClass: 'real' });
    expect(await outcome(w.publish({ backend: other.backend() }))).toEqual(gate('identity'));
    expect(other.calls).toEqual([]);
  });
});

describe('RC07 上传集合(M-RC-UPLOAD-EXACT)', () => {
  it('暂存目录多一个 / 少一个文件 -> upload_set,零连接', async () => {
    const more = await realWorld({
      beforeSeal: (fs) => fs.writeFile(`${PENDING}/extra.md`, 'extra page\n'),
    });
    const fewer = await realWorld({ beforeSeal: (fs) => fs.remove(`${PENDING}/index.md`) });
    expect([await outcome(more.publish()), await outcome(fewer.publish())]).toEqual([
      gate('upload_set'),
      gate('upload_set'),
    ]);
    expect([more.mem.calls, fewer.mem.calls]).toEqual([[], []]);
  });
});

describe('RC08 判分(M-RC-JUDGED / M-RC-JUDGED-WORST / M-RC-JUDGED-BIND)', () => {
  it('判分缺 / 只有 2 次 / 别的版本 fail / 未完成 / 不带 release_sha256 -> judged_missing', async () => {
    const cases = {
      none: [],
      two: [{ rel: 'self' }, { rel: 'self' }],
      other_fail: [
        { rel: 'self' },
        { rel: 'self' },
        { rel: 'self' },
        { rel: h64('other-release'), pass: false },
      ],
      start_only: [
        { rel: 'self' },
        { rel: 'self' },
        { rel: 'self' },
        { rel: 'self', stage: 'start' },
      ],
      unbound: [{ rel: null }, { rel: null }, { rel: null }],
      two_plus_other: [{ rel: 'self' }, { rel: 'self' }, { rel: h64('other-release') }],
    } as const;
    const got: Record<string, unknown> = {};
    for (const [k, evals] of Object.entries(cases)) {
      const w = await realWorld({ evals });
      got[k] = await outcome(w.publish());
      expect(w.mem.calls).toEqual([]);
    }
    for (const k of Object.keys(cases)) expect([k, got[k]]).toEqual([k, gate('judged_missing')]);
  });
  it('混用题集锁 / 缺题集锁 / 链损坏 -> judged_missing', async () => {
    const w = await realWorld();
    const g = w.grantFacts();
    const got = [
      await outcome(
        w.publish({
          grant: { verify: async () => ({ ...g, current_eval_lock_sha256: h64('eval-lock-2') }) },
        }),
      ),
      await outcome(
        w.publish({ grant: { verify: async () => ({ ...g, grant_eval_lock_sha256: null }) } }),
      ),
    ];
    w.fs.overwrite(`${REGR}/run-e1/result.json`, utf8('{"broken":true}\n'));
    got.push(await outcome(w.publish()));
    expect(got).toEqual([gate('judged_missing'), gate('judged_missing'), gate('judged_missing')]);
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
});

describe('RC09 命中(M-RC-SCAN-BEFORE-WRITE / M-RC-SCAN-PATHS / M-RC-SCAN-VOID)', () => {
  it('封存后新增样本词命中活跃面 -> E_LEAK_SCAN_HIT 且写作废(hit);再跑 not_sealed', async () => {
    const w = await realWorld();
    w.fs.append(`${CAPTURE_ROOTS.logs}/l.txt`, ` ${SAMPLE_A}`);
    expect(await outcome(w.publish())).toEqual({
      ok: false,
      code: 'E_LEAK_SCAN_HIT',
      reason: undefined,
    });
    expect(voidReason(w)).toBe('hit');
    expect(await outcome(w.publish())).toEqual(gate('not_sealed'));
    expect(untouched(w)).toEqual(UNTOUCHED);
  });
  it('只有上传扫描能见到的命中(内容 / 路径名 / 项目名里的凭证值)-> E_LEAK_SCAN_HIT{upload_set} 且写作废,零版本内容写', async () => {
    const got: Record<string, unknown> = {};
    const worlds: Record<string, RealWorld> = {
      content: await realWorld({ extra: { 'notes.md': `# notes\nvalue ${CRED}\n` } }),
      path: await realWorld({ extra: { [`p-${CRED}.md`]: '# clean\n' } }),
      label: await realWorld(),
    };
    for (const [k, w] of Object.entries(worlds)) {
      const over =
        k === 'label'
          ? {
              cfg: {
                project: { name: `x-${CRED}`, corpus: 'real' as const },
                allowCategories: ['docs'],
                approvals: [storageApproval()],
                approvalId: 'st-1',
              },
            }
          : {};
      const r = await w
        .publish(over)
        .then(() => 'ok')
        .catch((e: { code?: string; detail?: { channel_id?: string } }) =>
          [e.code, e.detail?.channel_id].join(':'),
        );
      got[k] = [r, voidReason(w), untouched(w)];
    }
    for (const k of Object.keys(worlds))
      expect([k, got[k]]).toEqual([k, ['E_LEAK_SCAN_HIT:upload_set', 'hit', UNTOUCHED]]);
  });
});

describe('RC10 词源(M-RC-SCAN-WORDS)', () => {
  it('样本缺失 / 为空、发布凭证缺 / 为空 -> E_LEAK_SCAN_FAILED,零连接零写、不写作废', async () => {
    const got: Record<string, unknown> = {};
    const run = async (k: string, f: (w: RealWorld) => Promise<unknown>) => {
      const w = await realWorld();
      const r = await outcome(f(w) as Promise<unknown>);
      got[k] = [r.code, r.reason, w.mem.objects.size, w.fs.exists(VOID)];
    };
    await run('samples_missing', (w) => {
      w.fs.remove('/home/u/words/samples.txt');
      return w.publish();
    });
    await run('samples_empty', (w) => {
      w.fs.overwrite('/home/u/words/samples.txt', '\n');
      return w.publish();
    });
    await run('cred_none', (w) => w.publish({ credentialSources: [] }));
    await run('cred_empty', (w) => w.publish({ credentialSources: [() => '  '] }));
    await run('cred_throws', (w) =>
      w.publish({
        credentialSources: [
          () => {
            throw new Error('unset');
          },
        ],
      }),
    );
    const words = ['E_LEAK_SCAN_FAILED', 'words_missing', 0, false];
    expect(got['cred_none']).toEqual(words);
    expect(got['cred_empty']).toEqual(words);
    expect(got['cred_throws']).toEqual(words);
    for (const k of ['samples_missing', 'samples_empty'])
      expect([k, (got[k] as unknown[])[0], (got[k] as unknown[]).slice(2)]).toEqual([
        k,
        'E_LEAK_SCAN_FAILED',
        [0, false],
      ]);
  });
});

describe('RC13 不回显(M-RC-NOECHO)', () => {
  it('正文植入标记:各错误与成功结局里零命中', async () => {
    const seen: string[] = [];
    const record = async (w: RealWorld, over: Parameters<RealWorld['publish']>[0] = {}) => {
      try {
        seen.push(JSON.stringify(await w.publish(over)));
      } catch (e) {
        const x = e as { code?: string; detail?: unknown; message?: string };
        seen.push(JSON.stringify([x.code, x.detail, x.message]));
      }
    };
    const page = { 'notes.md': `# notes\n${MARKER}\n` };
    const ok = await realWorld({ extra: page });
    await record(ok);
    await record(ok);
    await record(await realWorld({ extra: page, evals: [] }));
    await record(await realWorld({ extra: { ...page, 'leak.md': `x ${CRED}\n` } }));
    const appr = await realWorld({ extra: page });
    appr.setNow('2026-08-01T00:00:00Z');
    await record(appr);
    expect(seen.length).toBe(5);
    expect(seen.filter((s) => s.includes(MARKER) || s.includes(CRED))).toEqual([]);
  });
});

describe('RC16 只追加(M-RC-APPEND-ONLY)', () => {
  it('封存后活跃面合法追加 / 新增干净文件 -> 仍可发布', async () => {
    const w = await realWorld();
    w.fs.append(`${CAPTURE_ROOTS.logs}/l.txt`, ' more clean text');
    w.fs.append(CAPTURE_ROOTS.proc_stdout, 'later line\n');
    w.fs.writeFile(`${DATA}/later.txt`, 'clean later\n');
    expect((await outcome(w.publish())).ok).toBe(true);
    expect(w.fs.exists(VOID)).toBe(false);
  });
  it('改写既有字节(采集流 / 暂存页面)-> not_sealed 并作废', async () => {
    const got: unknown[] = [];
    for (const p of [CAPTURE_ROOTS.proc_stdout, `${PENDING}/index.md`]) {
      const w = await realWorld();
      const b = Buffer.from(w.fs.bytes(p));
      b[0] = (b[0] as number) ^ 0x01;
      w.fs.overwrite(p, b);
      got.push([(await outcome(w.publish())).reason, voidReason(w), untouched(w)]);
    }
    expect(got).toEqual([
      ['not_sealed', 'prefix_changed', UNTOUCHED],
      ['not_sealed', 'prefix_changed', UNTOUCHED],
    ]);
  });
});

describe('属性:任何拒绝路径零上传、零指针提交、零作废记录误写', () => {
  type Mut = { name: string; voids: boolean; apply: (w: RealWorld) => object };
  const cfgReal = (o: object = {}) => ({
    project: { name: 'demo', corpus: 'real' as const },
    allowCategories: ['docs'],
    approvals: [storageApproval()],
    approvalId: 'st-1',
    ...o,
  });
  const MUTS: Mut[] = [
    { name: 'open', voids: false, apply: () => ({ realOpenBackends: [] }) },
    { name: 'approval', voids: false, apply: () => ({ cfg: cfgReal({ approvals: [] }) }) },
    {
      name: 'grant',
      voids: false,
      apply: (w) => ({
        grant: { verify: async () => ({ ...w.grantFacts(), grant_sha256: h64('g2') }) },
      }),
    },
    {
      name: 'judged',
      voids: false,
      apply: (w) => ({
        grant: {
          verify: async () => ({ ...w.grantFacts(), current_eval_lock_sha256: h64('e2') }),
        },
      }),
    },
    { name: 'cred', voids: false, apply: () => ({ credentialSources: [] }) },
    {
      name: 'credentials_absent',
      voids: false,
      apply: (w) => ({ backend: w.mem.backend({ credentials: false }) }),
    },
    {
      name: 'void_exists',
      voids: false,
      apply: (w) => {
        w.fs.writeFile(VOID, 'x');
        return {};
      },
    },
    {
      name: 'reference_hit',
      voids: true,
      apply: (w) => {
        w.fs.append(`${CAPTURE_ROOTS.logs}/l.txt`, ` ${SAMPLE_A}`);
        return {};
      },
    },
    {
      name: 'prefix',
      voids: true,
      apply: (w) => {
        const b = Buffer.from(w.fs.bytes(CAPTURE_ROOTS.proc_stderr));
        b[0] = (b[0] as number) ^ 0x02;
        w.fs.overwrite(CAPTURE_ROOTS.proc_stderr, b);
        return {};
      },
    },
    {
      name: 'upload_hit',
      voids: true,
      apply: () => ({ cfg: cfgReal({ project: { name: `x-${CRED}`, corpus: 'real' } }) }),
    },
    {
      name: 'seal_bind',
      voids: false,
      apply: () => ({ __flags: { seal_id: h64('s2').slice(0, 32) } }),
    },
  ];
  it('随机组合拒绝因素:必拒;远端零版本内容写、零提交;作废记录只在命中 / 前缀变化时出现', async () => {
    await holds(
      fc.asyncProperty(fc.subarray(MUTS, { minLength: 1, maxLength: 3 }), async (muts) => {
        const w = await realWorld();
        let over: Record<string, unknown> = {};
        let flags: Record<string, string> = {};
        for (const m of muts) {
          const o = m.apply(w) as Record<string, unknown>;
          const { __flags, ...rest } = o as { __flags?: Record<string, string> };
          over = { ...over, ...rest };
          if (__flags !== undefined) flags = { ...flags, ...__flags };
        }
        const preVoid = w.fs.exists(VOID);
        const r = await outcome(w.publish(over as never, flags as never));
        const wrote = !preVoid && w.fs.exists(VOID);
        return (
          !r.ok &&
          w.mem.objects.size === 0 &&
          !w.mem.calls.includes('writePrefix') &&
          !w.mem.calls.includes('commit') &&
          w.mem.view().pointer === null &&
          w.locks.held === 0 &&
          (!wrote || muts.some((m) => m.voids))
        );
      }),
      { numRuns: 25 },
    );
  });
});

describe('拒绝次序(§20.13a 末段,不短路:先到的闸拒绝)', () => {
  it('开门表 < 登记链 < 封存 < grant < 判分 < 审批 < 凭证 < 上传扫描', async () => {
    const w = await realWorld({ build: 'start', evals: [] });
    w.fs.remove(`${SEAL_DIR}/pass.json`);
    const r1 = await outcome(w.publish({ realOpenBackends: [] }));
    const r2 = await outcome(w.publish());
    expect([r1.reason, r2.reason]).toEqual(['real_corpus', 'build_record']);
    const v = await realWorld({ evals: [] });
    const r3 = await outcome(
      v.publish({
        cfg: {
          project: { name: 'demo', corpus: 'real' },
          allowCategories: ['docs'],
          approvals: [],
          approvalId: 'st-1',
        },
        grant: { verify: async () => ({ ...v.grantFacts(), grant_sha256: h64('z') }) },
      }),
    );
    const r4 = await outcome(
      v.publish({
        cfg: {
          project: { name: 'demo', corpus: 'real' },
          allowCategories: ['docs'],
          approvals: [],
          approvalId: 'st-1',
        },
      }),
    );
    const u = await realWorld();
    const r5 = await outcome(
      u.publish({
        cfg: {
          project: { name: 'demo', corpus: 'real' },
          allowCategories: ['docs'],
          approvals: [],
          approvalId: 'st-1',
        },
        credentialSources: [],
      }),
    );
    const r6 = await outcome(
      u.publish({ backend: u.mem.backend({ credentials: false }), credentialSources: [] }),
    );
    expect([r3.reason, r4.reason, r5.code, r6.code]).toEqual([
      'grant',
      'judged_missing',
      'E_APPROVAL_MISSING',
      'E_BACKEND_CREDENTIAL',
    ]);
  });
});
