import { describe, expect, it } from 'vitest';
import { captureReceipts, makeCaptureRootVerifier } from '../../src/leakscan/capture-map.js';
import { scanOneSurface, scanSurfaces } from '../../src/leakscan/scan.js';
import { sealRun } from '../../src/leakscan/seal.js';
import {
  makeProbeMarkers,
  markerList,
  PROBE_CHANNELS,
  runSelfTest,
  type SelfTestInput,
} from '../../src/leakscan/selftest.js';
import { CHANNELS, type ChannelId, type SurfaceManifestEntry } from '../../src/leakscan/types.js';
import {
  isProductionVocab,
  LeakVocabulary,
  loadWordSources,
  markerOnlyVocabulary,
} from '../../src/leakscan/words.js';
import { PathGuard } from '../../src/paths/guard.js';
import { CAPTURE_CHANNELS, PROBE_ENV_OF } from '../../src/ports/capture.js';
import { sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { settled } from '../helpers/settled.js';
import { DurableFs } from './durable-fs.js';
import { ENDPOINT, synth } from './env.js';
import { FakeCapture, SYNTH_VAL, makeScWorld, SC, seqIds } from './sc-env.js';
import { kitOf, makeWorld, reasonOf } from './seal-env.js';
import fc from 'fast-check';

/**
 * S5.5-c2 植入自测的单元用例(§7.3 / §7.7.1 / §7.8):标记、仅标记词表、生产词表区分、`runSelfTest` 直接调用。
 * 经编排器的整链路用例在 `runner.test.ts`;真子进程在 `runner-real.test.ts`。
 */
const MARK = `kwexc${synth('selftest-mark', 12)}`;

describe('合成标记', () => {
  it('每个适用(local)频道各一个、互不相同,形如 kwprobe-<频道>-<32hex>,>= 4 码点,由 IdSource 生成', () => {
    const ids = seqIds();
    const m = makeProbeMarkers(ids);
    const local = CHANNELS.filter((c) => c.local).map((c) => c.id);
    expect([...PROBE_CHANNELS]).toEqual(local);
    expect(ids.calls).toBe(10);
    const vals = markerList(m);
    expect(vals).toHaveLength(10);
    expect(new Set(vals).size).toBe(10);
    for (const ch of local) expect(m[ch], ch).toMatch(new RegExp(`^kwprobe-${ch}-[0-9a-f]{32}$`));
    expect(Object.isFrozen(m)).toBe(true);
    // 远端两频道没有标记
    expect(m.remote_steps).toBeUndefined();
    expect(m.remote_job_log).toBeUndefined();
  });
  it('IdSource 给出不合规的值(非 32 位十六进制 / 非字符串 / 抛出)-> 失败,不生成标记', () => {
    for (const bad of ['xyz', '', 'A'.repeat(32), 7 as unknown as string]) {
      expect(() => makeProbeMarkers({ next: () => bad })).toThrowError(/E_LEAK_SCAN_FAILED/);
    }
    expect(() =>
      makeProbeMarkers({
        next: () => {
          throw new Error(MARK);
        },
      }),
    ).toThrow();
  });
});

describe('仅标记词表 与 生产词表', () => {
  it('markerOnlyVocabulary:空 / 过短 / 非字符串 -> 失败;合法的能扫出标记;不是生产词表', async () => {
    expect(reasonOf(await settled(Promise.resolve().then(() => markerOnlyVocabulary([]))))).toBe(
      'words_missing',
    );
    expect(
      reasonOf(await settled(Promise.resolve().then(() => markerOnlyVocabulary(['abc'])))),
    ).toBe('words_unsafe');
    expect(
      reasonOf(
        await settled(Promise.resolve().then(() => markerOnlyVocabulary([7 as unknown as string]))),
      ),
    ).toBe('words_unsafe');
    const v = markerOnlyVocabulary([`kwprobe-x-${'a'.repeat(32)}`]);
    expect(v).toBeInstanceOf(LeakVocabulary);
    expect(isProductionVocab(v)).toBe(false);
  });
  it('isProductionVocab:只认 loadWordSources 签发的(伪造 / 原型伪造 / 非对象一律否)', async () => {
    const world = makeScWorld();
    const real = await loadWordSources({
      fs: world,
      samplesPath: SC.samples,
      uid: world.uid,
      keySource: () => SYNTH_VAL,
      endpoint: ENDPOINT,
    });
    expect(isProductionVocab(real)).toBe(true);
    for (const forged of [
      {},
      Object.create(LeakVocabulary.prototype),
      { ...real },
      null,
      undefined,
      'x',
      7,
    ])
      expect(isProductionVocab(forged)).toBe(false);
  });
  it('封存只认生产词表:仅标记词表即使扫得出 clean 也不得签发 PASS(words_missing,控制目录零写入)', async () => {
    const fs = makeWorld();
    const kit = await kitOf(fs, { vocab: markerOnlyVocabulary([`kwprobe-x-${'b'.repeat(32)}`]) });
    const r = await settled(sealRun(kit.input));
    expect(reasonOf(r)).toBe('words_missing');
    expect(fs.names('/ctrl')).toEqual([]);
  });
  it('本次运行的标记保留在生产词表里:残留标记文件让生产扫描命中(rule word:synthetic_marker:raw)', async () => {
    const fs = makeScWorld();
    const markers = makeProbeMarkers(seqIds());
    const vocab = await loadWordSources({
      fs,
      samplesPath: SC.samples,
      uid: fs.uid,
      keySource: () => SYNTH_VAL,
      endpoint: ENDPOINT,
      markers: markerList(markers),
    });
    const res = await scanOneSurface({
      fs,
      vocab,
      channel_id: 'tool_worktree',
      root: SC.repo,
    });
    expect(res.hits).toEqual([]);
    fs.writeFile(`${SC.repo}/src/left.txt`, `${markers.logs as string}\n`);
    const again = await scanOneSurface({ fs, vocab, channel_id: 'tool_worktree', root: SC.repo });
    expect(again.hits.map((h) => h.rule_id)).toEqual(['word:synthetic_marker:raw']);
  });
});

/** 直接调用 `runSelfTest` 的世界:生产会话由假采集建好,基准同口径。 */
async function selfWorld(
  fsIn?: DurableFs,
  tweak?: (cap: FakeCapture) => void,
): Promise<{
  fs: DurableFs;
  cap: FakeCapture;
  input: SelfTestInput;
  baseline: SurfaceManifestEntry;
}> {
  const fs = fsIn ?? makeScWorld();
  const ids = seqIds();
  const markers = makeProbeMarkers(ids);
  const guard = new PathGuard({ fs, uid: fs.uid, toolRepoRoot: SC.repo, allowInsideGit: false });
  const verify = makeCaptureRootVerifier({
    fs,
    guard,
    uid: fs.uid,
    control_root: SC.ctrl,
    surface_roots: [
      { channel_id: 'data_dir', root: SC.data },
      { channel_id: 'storage_root', root: SC.store },
      { channel_id: 'external_out', root: SC.out },
      { channel_id: 'tool_worktree', root: SC.repo },
    ],
  });
  const cap = new FakeCapture(fs, verify);
  const vocab = await loadWordSources({
    fs,
    samplesPath: SC.samples,
    uid: fs.uid,
    keySource: () => SYNTH_VAL,
    endpoint: ENDPOINT,
    markers: markerList(markers),
  });
  const base = await scanOneSurface({ fs, vocab, channel_id: 'tool_worktree', root: SC.repo });
  const launched = await cap.launch({
    run_id: SC.run,
    capture_root: SC.cap,
    tool_repo_root: SC.repo,
    child: { file: SC.node, args: ['kw.js'], cwd: SC.cap, env: {} },
    signal: new AbortController().signal,
  });
  if (launched.kind !== 'ok') throw new Error('launch');
  tweak?.(cap); // 只作用于之后的探针启动(生产会话已建好)
  const receipts = await captureReceipts(launched.session);
  const surfaces: Partial<Record<ChannelId, string>> = {
    data_dir: SC.data,
    storage_root: SC.store,
    external_out: SC.out,
    ...launched.session.roots,
    tool_worktree: SC.repo,
  };
  const input: SelfTestInput = {
    fs,
    run_id: SC.run,
    markers,
    ids,
    capture: cap,
    capture_root: SC.cap,
    tool_repo_root: SC.repo,
    node: SC.node,
    probe_entry: SC.probe,
    signal: new AbortController().signal,
    surfaces,
    receipts,
    worktree_baseline: base.entry,
  };
  return { fs, cap, input, baseline: base.entry };
}

describe('runSelfTest(直接调用)', () => {
  it('回执:run_id 相符,probed = 全部适用可写频道(9 个,频道序),夹具命中与探针清除都为 true;探针与生产根探针文件都不在', async () => {
    const w = await selfWorld();
    const r = await settled(runSelfTest(w.input));
    expect(r.ok && r.value).toEqual({
      run_id: SC.run,
      completed: true,
      probed: CHANNELS.filter((c) => c.local && c.kind === 'writable').map((c) => c.id),
      readonly_fixture_hit: true,
      probes_removed: true,
    });
    expect(w.fs.names(SC.cap)).toEqual([SC.run]);
    for (const d of [SC.data, SC.store, SC.out])
      expect(
        w.fs.names(d).filter((n) => n.startsWith('.kw-probe-')),
        d,
      ).toEqual([]);
    // 工作树一字未动
    expect(w.fs.text(`${SC.repo}/src/x.ts`)).toBe('export const x = 1;\n');
  });

  it('探针运行目录的 id 合规:probe-<32hex>,采集端口收到的 run_id / capture_root / 子进程参数数组', async () => {
    const w = await selfWorld();
    const done = await settled(runSelfTest(w.input));
    expect(done.ok).toBe(true);
    const probe = w.cap.launches.find((l) => l.run_id.startsWith('probe-'));
    expect(probe?.run_id).toMatch(/^probe-[0-9a-f]{32}$/);
    expect(probe?.run_id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    expect(probe?.capture_root).toBe(SC.cap);
    expect(probe?.child.file).toBe(SC.node);
    expect(probe?.child.args).toEqual([SC.probe]);
    // 六个标记经 KW_PROBE_* 传入,值互不相同,且就是本次词表里的标记
    const env = probe?.child.env ?? {};
    expect(Object.keys(env).sort()).toEqual(
      [
        'KW_PROBE_BATCH_ARTIFACTS',
        'KW_PROBE_ERROR_OUTPUT',
        'KW_PROBE_LOGS',
        'KW_PROBE_PR_DRAFT',
        'KW_PROBE_PROC_STDERR',
        'KW_PROBE_PROC_STDOUT',
      ].sort(),
    );
    expect(new Set(Object.values(env)).size).toBe(6);
    for (const ch of CAPTURE_CHANNELS) expect(Object.values(env)).toContain(w.input.markers[ch]);
  });

  it('§7.8.1 / §7.9.1 工作树基准:files / dirs / bytes / 两个摘要 / 根摘要任一不同 -> worktree_changed', async () => {
    for (const patch of [
      { files: 99 },
      { dirs: 99 },
      { bytes: 99 },
      { tree_sha256: sha256Hex('x') },
      { content_sha256: sha256Hex('y') },
      { root_sha256: sha256Hex('z') },
    ] as const) {
      const w = await selfWorld();
      const r = await settled(
        runSelfTest({ ...w.input, worktree_baseline: { ...w.baseline, ...patch } }),
      );
      expect(reasonOf(r), JSON.stringify(patch)).toBe('worktree_changed');
      // 失败时生产根探针文件也已清除
      for (const d of [SC.data, SC.store, SC.out])
        expect(
          w.fs.names(d).filter((n) => n.startsWith('.kw-probe-')),
          d,
        ).toEqual([]);
    }
  });

  it('§7.8.3 生产根探针:别的根里已有本次的标记(串线)-> selftest_failed{crossed};探针文件仍被清除', async () => {
    const w = await selfWorld();
    w.fs.writeFile(`${SC.store}/x.txt`, `${w.input.markers.data_dir as string}\n`);
    const r = await settled(runSelfTest(w.input));
    expect(r.ok ? undefined : (r.detail as { detail?: string }).detail).toBe('crossed');
    expect(w.fs.names(SC.data).filter((n) => n.startsWith('.kw-probe-'))).toEqual([]);
  });

  it('探针逐标记扫描命中数撞上上限(输出被截断)-> 封闭 reason limit,不进入生产根探针(没有创建任何探针文件)', async () => {
    const w = await selfWorld(undefined, (c) => {
      const orig = c.launch.bind(c);
      c.launch = async (req) => {
        const r = await orig(req);
        // 探针会话里,本频道的标记再多写一次:该频道的仅标记扫描出现 2 条命中
        if (r.kind === 'ok' && req.run_id.startsWith('probe-'))
          c.fs.append(r.session.roots.proc_stdout, `${req.child.env[PROBE_ENV_OF.proc_stdout]}\n`);
        return r;
      };
    });
    const r = await settled(runSelfTest({ ...w.input, limits: { hits: 1 } }));
    expect(reasonOf(r)).toBe('limit');
    expect(w.fs.trace.filter((t) => t.path.includes('.kw-probe-'))).toEqual([]);
    expect(w.fs.names(SC.cap)).toEqual([SC.run]);
  });

  it('探针结局不是 ok(refused)-> 保持封闭 reason launch_refused,且不碰同名的既有目录', async () => {
    const w = await selfWorld(undefined, (c) => {
      c.forced = { kind: 'refused' };
    });
    // 预置一个与探针同名前缀的目录(不是本次建的):不得被清理
    w.fs.mkdirp(`${SC.cap}/probe-keepme`, 0o700);
    const r = await settled(runSelfTest(w.input));
    expect(reasonOf(r)).toBe('launch_refused');
    expect(w.fs.exists(`${SC.cap}/probe-keepme`)).toBe(true);
  });

  it('入参不合规(run_id / 路径 / 探针入口)-> internal,零写入', async () => {
    const w = await selfWorld();
    const before = w.fs.n;
    for (const patch of [
      { run_id: 'Bad_Id' },
      { capture_root: '/cap/../x' },
      { node: 'node' },
      { probe_entry: 'capture-probe.js' },
    ])
      expect(
        reasonOf(await settled(runSelfTest({ ...w.input, ...patch }))),
        JSON.stringify(patch),
      ).toBe('internal');
    expect(w.fs.n).toBe(before);
  });

  it('属性:任一(非空)频道标记被关闭 / 串到别处,自测恒失败;从不返回回执', async () => {
    await holds(
      fc.asyncProperty(
        fc.constantFrom(...CAPTURE_CHANNELS),
        fc.constantFrom(...CAPTURE_CHANNELS),
        fc.boolean(),
        async (a, b, drop) => {
          fc.pre(drop || a !== b);
          const w = await selfWorld(undefined, (c) => {
            if (drop) c.drop.add(a);
            else c.cross.push({ from: a, to: b });
          });
          const r = await settled(runSelfTest(w.input));
          expect(reasonOf(r)).toBe('selftest_failed');
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe('scanSurfaces 与仅标记词表(逐标记隔离)', () => {
  it('同一布局里两个标记:各自的仅标记词表只报各自所在的频道(单次扫描分不出,所以必须隔离)', async () => {
    const w = await selfWorld();
    const [a, b] = [w.input.markers.logs as string, w.input.markers.pr_draft as string];
    w.fs.writeFile(`${w.input.surfaces.logs as string}/a.txt`, `${a}\n`);
    w.fs.writeFile(`${w.input.surfaces.pr_draft as string}/b.txt`, `${b}\n`);
    for (const [m, want] of [
      [a, 'logs'],
      [b, 'pr_draft'],
    ] as const) {
      const res = await scanSurfaces({
        fs: w.fs,
        vocab: markerOnlyVocabulary([m]),
        runLocation: 'local',
        surfaces: w.input.surfaces,
        receipts: w.input.receipts,
      });
      expect([...new Set(res.hits.map((h) => h.channel_id))]).toEqual([want]);
    }
  });
});
