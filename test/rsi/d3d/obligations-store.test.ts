/**
 * D3d 追加义务(真 `RsiStore`;W0-40 第 10 条 / W0-35 残余 ①②③ / D3c 创建审计直连):
 *  - `deferred_batch_head_gone_stays_deferred`(① 接受并登记):冻结后 HEAD 里原子文件不在 → 批次仍 deferred,账零写入,只延后不错写;文件回来后同键落地;
 *  - `landed_batch_near_unavailable_reports_deferred_ledger_unchanged`(② 接受并登记):已落地的批次在 near 不可用时报 deferred(近似判定先于存储端同键幂等),账逐字节不变;
 *  - `legacy_empty_near_batch_replay_with_ready_near_outcome_pinned`(③):旧 `near_fp=[]` 已落地的同键批次,在 near 就绪后重放:**不得报 applied**、账里那一项仍是 `[]`(不被悄悄改写);
 *    实际结果钉死 = `failed[{id, why=effects_key_conflict}]`、`already` 空(applied 键带旧批指纹 → 同键异内容);生产无存量(此前无创建调用方);
 *  - `veto_defers_then_lands_after_freeze_seam`:**生产装配的唯一构造点 `makeNearSourceFor`**(真私有 git 仓库 + 真只读 git 适配器)+ 独立于 ED1 的测试缝 `algo`:
 *    冻结前否决批次 deferred(账零写入),冻结后 `recoverTerminalEffects` 落地带真 near_fp 的黑名单项;
 *  - `creation_audit_first_then_settle_replay_single_line`:源提交 → first(区域 stamp)→ 结算 replay,审计恰一行,待办被清。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { makeNearSourceFor } from '../../../src/rsi/assemble-near.js';
import { productionGitSpawn } from '../../../src/rsi/auto/deps.js';
import { resolveGitPath } from '../../../src/rsi/auto/git-path.js';
import { settleCreationAudits } from '../../../src/rsi/personal/creation-audit-settle.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import { legacyKeyedEffects } from '../../../src/rsi/personal/effects-adapter.js';
import { newLayerRecorder } from '../../../src/rsi/personal/effects-layers.js';
import { recoverTerminalEffects } from '../../../src/rsi/personal/effects-recover.js';
import { parseHead } from '../../../src/rsi/personal/facts/facts-pure.js';
import type { FpKeyPort, NearAlgo } from '../../../src/rsi/personal/fp/fp-ports.js';
import { makeNearFpProducer, nearSketch } from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import type { NearFpSource } from '../../../src/rsi/personal/near-port.js';
import { makeCreationAuditSink, trackRegions } from '../../../src/rsi/store/creation-audit-sink.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { makeWorld as makeFactsWorld } from '../d1a/facts-world.js';
import {
  BOOT_OPTS,
  makeWorld as makeRepoWorld,
  repoDeps,
  withLock,
} from '../personal/repo-helpers.js';
import { entry, rec } from '../personal/transition-fixture.js';
import { MemStore } from '../personal/w3-fixture.js';
import { FILES, makeWorld as makeStoreWorld } from '../store/store-fixture.js';
import { READY_EMPTY } from '../d3c/near-fixture.js';

const AT_TERMINAL = '2026-11-10T08:00:00.000Z';
const ID_A = 'ra_0123456789ab';

async function setup() {
  const fw = makeFactsWorld();
  const relPath = fw.rec.target_paths[0] as string;
  const head = parseHead(fw.headText as string, relPath);
  if (head === null) throw new Error('夹具错误:HEAD 原子文件应可解析');
  const sw = await makeStoreWorld('mem');
  const store = new MemStore();
  const algo = { version: 'rsi-near-v1', frozen: true, threshold: 0.5 };
  const headState: { text: string | null } = { text: fw.headText };
  const fpKey: FpKeyPort = {
    read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
    ensure: async () => 'exists',
  };
  const producer = makeNearFpProducer(TEST_KEY);
  const real = makeNearFpSource({
    capability: makeNearFpCapabilitySource({ producer, fpKey, algo: algo as NearAlgo }),
    producer,
    headAtoms: { read: async () => headState.text },
  });
  // 账类批次(`terminal:` / `veto:` 键)的 `applyOnce` 调用计数:「账不变」既要字节不变,也要没有向账发起写入(R6-4);
  // `audit:` 键的审计行落地同样经 `applyOnce`(与账无关,恢复每轮都会按键重放一次),不计入
  const applyCalls = { n: 0 };
  const countingSink: typeof sw.store.sink = {
    ...sw.store.sink,
    applyOnce: (...a: Parameters<typeof sw.store.sink.applyOnce>) => {
      if (!a[0].startsWith('audit:')) applyCalls.n++;
      return sw.store.sink.applyOnce(...a);
    },
  };
  const sinkWith = (near: NearFpSource) =>
    legacyKeyedEffects({ sink: countingSink, store, recorder: newLayerRecorder(), near });
  const terminal = (id: string): PersonalLifecycleRecord =>
    rec('rejected', {
      id,
      content_sha256: head.sha256,
      terminal_reason: 'vetoed',
      transitions: [
        entry(1, 'proposed', '2026-10-01T00:00:00.000Z'),
        entry(2, 'rejected', AT_TERMINAL),
      ],
    });
  return {
    sw,
    store,
    headState,
    real,
    sinkWith,
    terminal,
    sketch: nearSketch(TEST_KEY, head.body),
    ledger: () => sw.backend.readLedger(),
    /** 账文件的原始字节(不经解析 / 规范化:内容等价但字节变动的重写也会被发现) */
    ledgerRaw: async () => (await sw.bytes(FILES.effects))?.toString('base64') ?? null,
    applyCalls,
  };
}

describe('W0-35 残余 ①②③(接受并登记的行为被钉住)', () => {
  it('deferred_batch_head_gone_stays_deferred:冻结后 HEAD 里原子文件不在 → 仍 deferred、账零写入(只延后不错写);重试仍 deferred;文件回来后同键落地', async () => {
    const s = await setup();
    s.store.put(s.terminal(ID_A));
    const original = s.headState.text;
    s.headState.text = null; // 原子文件已不在 HEAD
    const sink = s.sinkWith(s.real);
    for (let i = 0; i < 2; i++) {
      const r = await recoverTerminalEffects({ store: s.store, effects: sink });
      expect(r.deferred, `run ${i}`).toEqual([ID_A]);
      expect(r.applied).toEqual([]);
      expect(r.failed).toEqual([]);
      const led = await s.ledger();
      expect(led.gen).toBe(0);
      expect(led.blacklist).toEqual([]);
      expect(led.tombstones).toEqual([]);
    }
    s.headState.text = original;
    const r3 = await recoverTerminalEffects({ store: s.store, effects: sink });
    expect(r3.applied).toEqual([ID_A]);
    expect((await s.ledger()).blacklist[0]?.near_fp).toEqual(s.sketch);
  });

  it('landed_batch_near_unavailable_reports_deferred_ledger_unchanged:已落地批次在 near 不可用时报 deferred(近似判定先于同键幂等),账不变', async () => {
    const s = await setup();
    s.store.put(s.terminal(ID_A));
    const sink = s.sinkWith(s.real);
    const r1 = await recoverTerminalEffects({ store: s.store, effects: sink });
    expect(r1.applied).toEqual([ID_A]);
    const before = canonicalJson(await s.ledger());
    const rawBefore = await s.ledgerRaw();
    expect(rawBefore, '前提:账文件已落盘').not.toBeNull();
    const callsBefore = s.applyCalls.n;
    s.headState.text = null;
    const r2 = await recoverTerminalEffects({ store: s.store, effects: sink });
    expect(r2.deferred).toEqual([ID_A]);
    expect(r2.already).toEqual([]);
    expect(r2.applied).toEqual([]);
    expect(canonicalJson(await s.ledger())).toBe(before);
    expect(await s.ledgerRaw(), '账文件原始字节逐字节不变').toBe(rawBefore);
    expect(s.applyCalls.n, 'near 不可用时没有向存储端发起写入').toBe(callsBefore);
  });

  it('legacy_empty_near_batch_replay_with_ready_near_outcome_pinned:旧 near_fp=[] 同键批次在 near 就绪后重放:不 applied、账里仍是 [](不被改写);实际结果钉死 = failed{id:ID_A, effects_key_conflict}', async () => {
    const s = await setup();
    s.store.put(s.terminal(ID_A));
    // 旧行为:`near_fp = []` 落地(READY_EMPTY 替身 = D3c 之前的夹具口径)
    const r0 = await recoverTerminalEffects({
      store: s.store,
      effects: s.sinkWith(READY_EMPTY),
    });
    expect(r0.applied).toEqual([ID_A]);
    expect((await s.ledger()).blacklist[0]?.near_fp).toEqual([]);
    const before = canonicalJson(await s.ledger());
    const rawBefore = await s.ledgerRaw();
    // 现在 near 就绪(真来源,冻结):同键批次重放
    const r1 = await recoverTerminalEffects({ store: s.store, effects: s.sinkWith(s.real) });
    expect(r1.applied).toEqual([]);
    expect(r1.deferred).toEqual([]);
    // 钉住的实际行为(契约第 10 条③):账里的 applied 键带旧批指纹(near_fp=[]),新批 near_fp 非空 → 同键异内容 = effects_key_conflict;
    // 该批整体失败、零写入(下面账字节不变);不是 already(键未满足),也不是 deferred。
    expect(r1.already).toEqual([]);
    expect(r1.failed).toHaveLength(1);
    expect(r1.failed[0]?.id).toBe(ID_A);
    expect(r1.failed[0]?.why).toMatch(/^rsi store: effects_key_conflict: key:/);
    expect(canonicalJson(await s.ledger())).toBe(before);
    expect(await s.ledgerRaw(), '同键冲突整批失败:账文件原始字节逐字节不变').toBe(rawBefore);
    expect((await s.ledger()).blacklist[0]?.near_fp).toEqual([]);
  });
});

describe('veto_defers_then_lands_after_freeze_seam(生产构造点 makeNearSourceFor + 真 git;测试缝 algo 独立于 ED1)', () => {
  it('冻结前否决批次 deferred、账零写入;冻结后 recoverTerminalEffects 落地带真 near_fp 的黑名单项;再恢复 already', async () => {
    const gitPath = await resolveGitPath();
    if (gitPath === null) throw new Error('验证机缺 git');
    const fw = makeFactsWorld();
    const relPath = fw.rec.target_paths[0] as string;
    const head = parseHead(fw.headText as string, relPath);
    if (head === null) throw new Error('夹具错误');
    // 真私有仓库:建仓并提交含该原子文件的一棵树(commitPersonal 写 head.json)
    const rw = await makeRepoWorld('d3d-near-seam-');
    await withLock(rw, async (locks) => {
      const open = await openPersonalRepo(repoDeps(rw), locks, BOOT_OPTS);
      if (open.kind !== 'ready') throw new Error(`bootstrap:${JSON.stringify(open)}`);
      const res = await commitPersonal(repoDeps(rw), locks, {
        kind: 'transition',
        txnId: '2'.padEnd(16, '0'),
        candidateIds: [],
        upserts: [{ path: relPath, content: fw.headText as string }],
        deletes: [],
      });
      if (res.status !== 'committed') throw new Error(`seed:${JSON.stringify(res)}`);
    });
    const sw = await makeStoreWorld('mem');
    const store = new MemStore();
    const algo = { version: 'rsi-near-v1', frozen: false, threshold: 0.5 };
    // R6-3:同一次执行里验证「能力快照与哈希用同一把 key」——每个阶段内第一次读返回 TEST_KEY、其后每次读返回**另一把** key;
    // 若实现在一次 forVeto 里读了第二次,落账的 near_fp 就会按另一把 key 算,与下面的 nearSketch(TEST_KEY, …) 不等
    const OTHER_KEY = Uint8Array.from(TEST_KEY, (b) => (b + 1) & 0xff);
    const keyReads = { n: 0 };
    const fpKey: FpKeyPort = {
      read: async () => ({
        kind: 'ok',
        key: keyReads.n++ === 0 ? Uint8Array.from(TEST_KEY) : OTHER_KEY,
      }),
      ensure: async () => 'exists',
    };
    const near = makeNearSourceFor({
      io: rw.io,
      home: rw.home,
      gitDir: path.join(rw.h.repoDir, '.git'),
      gitPath: async () => gitPath,
      gitSpawn: productionGitSpawn,
      algo: algo as NearAlgo,
      fpKey,
    });
    const sink = legacyKeyedEffects({
      sink: sw.store.sink,
      store,
      recorder: newLayerRecorder(),
      near,
    });
    const vetoed = rec('rejected', {
      id: ID_A,
      content_sha256: head.sha256,
      target_paths: [relPath], // 与种进真仓库的原子文件同一路径(rec 缺省路径不同会读成 head_absent)
      terminal_reason: 'vetoed',
      transitions: [
        entry(1, 'proposed', '2026-10-01T00:00:00.000Z'),
        entry(2, 'rejected', AT_TERMINAL),
      ],
    });
    store.put(vetoed);
    const r1 = await recoverTerminalEffects({ store, effects: sink });
    expect(r1.deferred, '冻结前').toEqual([ID_A]);
    const led1 = await sw.backend.readLedger();
    expect(led1.gen).toBe(0);
    expect(led1.blacklist).toEqual([]);

    algo.frozen = true; // 测试缝:生产不传 algo
    keyReads.n = 0; // 冻结后阶段:第一次读 = TEST_KEY,其后 = OTHER_KEY
    const r2 = await recoverTerminalEffects({ store, effects: sink });
    expect(r2.failed, JSON.stringify(r2)).toEqual([]);
    expect(r2.applied, `冻结后(真 git 读到 HEAD 原子文件):${JSON.stringify(r2)}`).toEqual([ID_A]);
    const led2 = await sw.backend.readLedger();
    expect(led2.blacklist).toHaveLength(1);
    expect(led2.blacklist[0]?.near_fp).toEqual(nearSketch(TEST_KEY, head.body));
    expect(keyReads.n, '冻结后落地这一次恢复里 fp.key 只读一次').toBe(1);
    // 第三次恢复:key 读数归零(第一次读 = 同一把 TEST_KEY),同键同内容 → already;
    // 若不归零,第二次读返回 OTHER_KEY,near_fp 变了 = 同键异内容(effects_key_conflict),那是 R6-3 夹具自己制造的差异,不是 already 的被测行为
    keyReads.n = 0;
    const r3 = await recoverTerminalEffects({ store, effects: sink });
    expect(r3.already).toEqual([ID_A]);
    expect(r3.failed).toEqual([]);
  });
});

describe('creation_audit_first_then_settle_replay_single_line(真 RsiStore)', () => {
  it('源提交的 first(区域 stamp,at = 记录创建条目的 at)→ 结算 replay:审计恰一行、待办被清;再结算空操作', async () => {
    const w = await makeStoreWorld('mem');
    const tracker = trackRegions(() => w.store.seal.open(w.personal));
    const sink = makeCreationAuditSink({ appender: w.store.appender, regions: tracker });
    const fw = makeFactsWorld();
    const r = fw.rec;
    const pending = r.creation_audit_pending;
    if (pending === undefined) throw new Error('夹具错误:新建记录应带创建审计待办');
    // first:区域按记录的创建时间 stamp,行的 at 与 stamp 相等
    const region = await tracker.open();
    region.stampFirst(() => new Date(pending.at));
    const { creationAuditItems } = await import('../../../src/rsi/personal/creation-audit.js');
    const items = creationAuditItems(r).map((i) => ({ line: i.line, idem_key: i.idem_key }));
    expect(items).toHaveLength(1);
    await sink.appendKeyed?.(items);
    expect(region.state).toBe('closed');
    const lines = async (): Promise<string[]> =>
      ((await w.bytes(FILES.audit))?.toString('utf8') ?? '').split('\n').filter((l) => l !== '');
    expect(await lines()).toHaveLength(1);
    // settle:权威副本仍带待办 → 同键 replay(区域已关)= already,删键提交
    const ms = new MemStore();
    ms.put(r);
    const out = await settleCreationAudits({ store: ms, audit: sink });
    expect(out.halt).toBeNull();
    expect(out.settled).toEqual([r.id]);
    expect(await lines()).toHaveLength(1);
    expect(ms.records.get(r.id)?.creation_audit_pending).toBeUndefined();
    const again = await settleCreationAudits({ store: ms, audit: sink });
    expect(again.settled).toEqual([]);
    expect(await lines()).toHaveLength(1);
  });
});
