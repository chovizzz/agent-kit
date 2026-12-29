/**
 * KW6 6r1 RC02(M-RC-BUILD-NO-UPLOAD / M-RC-BUILD-STAGE-PAIRED):真语料走远端的构建只暂存到 `data_dir/pending/<run_id>/`,
 * 零版本内容写、零指针提交;暂存与「真语料 + 远端」必须成对出现。测试装配开门(生产真语料开门表为空)。
 */
import { describe, expect, it } from 'vitest';
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import { approveAndConstruct, guardOf, storeEnv, wirePipeline } from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { runBuild, type PipelineDeps } from '../../src/pipeline/pipeline.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import { createRemoteBuildHooks } from '../../src/remote/orchestrate.js';
import { createPendingStage, parsePending } from '../../src/remote/pending.js';
import { createMirrorReader } from '../../src/remote/pull.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';
import { outcome } from '../helpers/outcome.js';
import { RemoteMem, storageApproval } from '../helpers/remote-mem.js';
import { h64, outcome as settle } from '../registry/env.js';

const RUN = 'run-s1';

async function machine(
  mem: RemoteMem,
  o: { corpus: 'fixture' | 'real'; stage: boolean; stated?: true },
) {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  if (o.stated) {
    // markdown 来源设为 stated,并去掉脚本里的明示生效标记:现行只能凭陈述
    const edit = (path: string, f: (t: string) => string): void => {
      const was = e.mem.readText(path);
      expect(f(was)).not.toBe(was);
      e.mem.overwrite(path, f(was));
    };
    edit(CONFIG, (y) =>
      y.replace('    format: markdown\n', '    format: markdown\n    currency: stated\n'),
    );
    edit(`${FIXTURE_ROOT}/fake-script.json`, (t) =>
      t.replace(/\\"effective_claimed\\":\s*true/g, '\\"effective_claimed\\":false'),
    );
  }
  const cfg0 = await e.cfg();
  const approved = await approveAndConstruct(cfg0, e.host);
  const guard = guardOf(cfg0, e.host);
  await guard.createPrivateDir(cfg0.paths.data_dir);
  await guard.createPrivateDir(cfg0.storage.local.root);
  await mkdirs(e.host.fs, `${cfg0.paths.data_dir}/ledger`);
  const { deps, budget } = wirePipeline(
    cfg0,
    e.host,
    approved,
    `b20260601-${e.host.proc.newNonce()}`,
  );
  void budget;
  const env = storeEnv(e.host);
  const stateDir = `${cfg0.paths.data_dir}/state`;
  const mirror = { ...env, fs: e.host.fs, root: cfg0.storage.local.root };
  const backend = mem.backend();
  const rd = {
    backend,
    openBackends: ['local', 'ssh'],
    realOpenBackends: ['ssh'],
    cfg: {
      project: { name: cfg0.project.name, corpus: o.corpus },
      allowCategories: cfg0.egress.allow_categories,
      approvals: [storageApproval({ categories: [...cfg0.egress.allow_categories] })] as never,
      approvalId: 'st-1',
    },
    clock: e.host.clock,
  };
  const lock = {
    host: env.host,
    pid: env.pid,
    isPidAlive: env.isPidAlive,
    sleep: env.sleep,
    newNonce: env.newNonce,
  };
  const spy = { publishes: 0, extracts: 0 };
  const allocs = createRemoteAllocators({
    store: backend.alloc,
    readHead: () => backend.source.readHead(),
    fs: e.host.fs,
    stateDir,
    newNonce: env.newNonce,
  });
  const rdeps: PipelineDeps = {
    ...deps,
    cfg: {
      ...cfg0,
      project: { ...cfg0.project, corpus: o.corpus },
      storage: { ...cfg0.storage, backend: 'ssh' },
    },
    generations: allocs.generations,
    revisions: allocs.revisions,
    publisher: {
      publish: async () => {
        spy.publishes++;
        throw new Error('publisher must not be called');
      },
    },
    previous: createMirrorReader({
      inner: createReleaseReader({
        ...env,
        fs: e.host.fs,
        root: cfg0.storage.local.root,
        timer: { every: () => () => undefined },
      }),
      fs: e.host.fs,
      stateDir,
      mirror,
      targetId: backend.source.targetId,
    }),
    extractor: {
      extract: async (c) => {
        spy.extracts++;
        return deps.extractor.extract(c);
      },
    },
    remote: createRemoteBuildHooks({ ...rd, pull: { mirror, stateDir, lock } }),
    ...(o.stage
      ? {
          stage: createPendingStage({
            fs: e.host.fs,
            dataDir: cfg0.paths.data_dir,
            runId: RUN,
            targetId: mem.targetId,
            grant_sha256: h64('grant'),
            corpus_lock_sha256: h64('corpus-lock'),
          }),
        }
      : {}),
  };
  return { e, cfg: cfg0, deps: rdeps, spy };
}

describe('RC02 真语料远端构建只暂存', () => {
  it('暂存的构建结果同样给出凭陈述现行的行数(CONTRACT §24 第 20 条);没有 stated 来源时不出键', async () => {
    for (const stated of [true, undefined]) {
      const mem = new RemoteMem({ corpusClass: 'real' });
      const a = await machine(mem, { corpus: 'real', stage: true, ...(stated ? { stated } : {}) });
      const built = await settle(runBuild(a.deps, { assertSealed: () => undefined }));
      expect(built).toMatchObject({ ok: true });
      if (!built.ok) return;
      expect(built.value.staged?.run_id).toBe(RUN);
      if (stated) expect(built.value.current_stated).toBe(2);
      else expect(Object.hasOwn(built.value, 'current_stated')).toBe(false);
    }
  });
  it('staged:pending/<run_id>/ 有渲染产物与 pending.json;零版本内容写、零提交、不调 Publisher', async () => {
    const mem = new RemoteMem({ corpusClass: 'real' });
    const a = await machine(mem, { corpus: 'real', stage: true });
    const seen: string[] = [];
    const built = await settle(
      runBuild(a.deps, { assertSealed: (m) => void seen.push(m.snapshot_id) }),
    );
    expect(built).toMatchObject({ ok: true });
    if (!built.ok) return;
    const s = built.value;
    expect(seen).toEqual([s.release_id.replace(/\.r\d+$/, '')]);
    expect(s.staged?.run_id).toBe(RUN);
    const dir = `${a.cfg.paths.data_dir}/pending/${RUN}`;
    const pj = a.e.mem.readBytes(`${dir}/pending.json`);
    expect(sha256Hex(pj)).toBe(s.staged?.pending_sha256);
    const p = parsePending(pj);
    expect([p.run_id, p.release_id, p.corpus_class, p.base, p.target_id_sha256]).toEqual([
      RUN,
      s.release_id,
      'real',
      null,
      sha256Hex(mem.targetId),
    ]);
    expect(a.e.mem.walk(dir)).toContain('RELEASE.json');
    expect([
      a.spy.publishes,
      mem.objects.size,
      mem.calls.filter((c) => c === 'writePrefix' || c === 'commit'),
      mem.view().pointer,
    ]).toEqual([0, 0, [], null]);
  });

  it('真语料没接封存口径核对(§24 第 5 条)-> E_INTERNAL{sealed_wiring},零模型调用、零远端调用、不开账不冻结', async () => {
    const mem = new RemoteMem({ corpusClass: 'real' });
    const a = await machine(mem, { corpus: 'real', stage: true });
    // 构建日志与锁目录照常写;快照与账本不动
    const sealed = (): string[] =>
      a.e.mem
        .walk(a.cfg.paths.data_dir)
        .filter((p) => p.startsWith('staged/') || p.startsWith('ledger/'));
    const before = sealed();
    expect(await outcome(runBuild(a.deps))).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'sealed_wiring',
    });
    expect([a.spy.extracts, mem.calls]).toEqual([0, []]);
    expect(sealed()).toEqual(before);
  });

  it('不成对:真语料远端缺暂存 / 合成语料给了暂存 -> E_INTERNAL{stage_wiring},零模型调用、零远端调用', async () => {
    const got = [];
    for (const o of [
      { corpus: 'real' as const, stage: false },
      { corpus: 'fixture' as const, stage: true },
    ]) {
      const mem = new RemoteMem({ corpusClass: o.corpus });
      const a = await machine(mem, o);
      got.push([await outcome(runBuild(a.deps)), a.spy.extracts, mem.calls]);
    }
    expect(got).toEqual([
      [{ ok: false, code: 'E_INTERNAL', reason: 'stage_wiring' }, 0, []],
      [{ ok: false, code: 'E_INTERNAL', reason: 'stage_wiring' }, 0, []],
    ]);
  });
});
