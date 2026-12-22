import { describe, expect, it } from 'vitest';
import {
  approveAndConstruct,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { extractPromptCfgOf, extractSystemOf } from '../../src/model/extract.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { createProvenance } from '../../src/model/provenance.js';
import type { FinalPayload } from '../../src/ports/provenance.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { settled } from '../helpers/settled.js';

/**
 * 组合根接线的正向用例(§19.16):真 `Provenance` 经 `wirePipeline` 同时到达管线闸、抽取器与判定器,整次构建走得通。
 * 三处任一漏接都会 fail-closed(请求形状与装配开关不符 -> 拒),不会泄漏,但构建跑不完——这里让它在合成语料上就暴露。
 */
describe('wirePipeline 带来源标签的整次构建', () => {
  const build = async (mode: 'null' | 'full' | 'empty-lock' | 'deny-verify') => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    const approved = await approveAndConstruct(cfg, e.host);
    const guard = guardOf(cfg, e.host);
    await guard.createPrivateDir(cfg.paths.data_dir);
    await guard.createPrivateDir(cfg.storage.local.root);
    await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
    const snap = await sourceReaderOf(e.host, true).freeze(cfg, 1);
    const files = new Map(
      snap.manifest.files.map((f): [string, string] => [f.path, f.frozen_sha256]),
    );
    expect(files.size).toBeGreaterThan(0);
    const real =
      mode === 'null'
        ? null
        : createProvenance({
            grantSha256: sha256Hex('grant'),
            corpusSha256: sha256Hex('corpus'),
            files: mode === 'empty-lock' ? new Map() : files,
            templates: {
              extract_system: extractSystemOf(extractPromptCfgOf(cfg)),
              verify_system: JUDGE_SYSTEM,
            },
          });
    // 真装配、真签发,只让**最终校验**拒绝判定载荷:拒绝必须自己从管线经判定器传到构建否决
    const provenance =
      real !== null && mode === 'deny-verify'
        ? {
            ...real,
            gate: {
              ...real.gate,
              verify: (pl: FinalPayload) =>
                pl.purpose === 'verify'
                  ? ({ ok: false, reason: 'chain' } as const)
                  : real.gate.verify(pl),
            },
          }
        : real;
    const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
    const { deps } = wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`, {
      source: sourceReaderOf(e.host, false),
      outbound: { scan: () => [] },
      provenance,
      attempt: null, // 本组只测来源标签;attempt 前置见 test/model/attempt-pipeline.test.ts
    });
    const current = `${cfg.storage.local.root}/current`;
    return { run: () => runBuild(deps, {}), published: () => e.mem.exists(current) };
  };
  it('带来源与不带来源的构建结果一致(事实数 > 0,零失败块)', async () => {
    const bare = await (await build('null')).run();
    const full = await build('full');
    expect(full.published()).toBe(false);
    const r = await settled(full.run());
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    const tagged = r.value;
    expect(full.published()).toBe(true);
    expect(tagged.counts.facts).toBeGreaterThan(0);
    expect(tagged.failed_chunks).toBe(0);
    expect(tagged.counts).toEqual(bare.counts);
    expect(tagged.gaps).toEqual(bare.gaps);
  });
  it('锁内没有任何文件:块因来源失败超过阈值 -> E_BUILD_INCOMPLETE,不发布', async () => {
    const b = await build('empty-lock');
    expect(await settled(b.run())).toMatchObject({ ok: false, code: 'E_BUILD_INCOMPLETE' });
    expect(b.published()).toBe(false);
  });
  it('最终校验拒绝判定载荷:拒绝从管线经判定器传到构建 -> E_BUDGET_VETO(provenance_in_verify),不发布', async () => {
    const b = await build('deny-verify');
    expect(await settled(b.run())).toMatchObject({
      ok: false,
      code: 'E_BUDGET_VETO',
      detail: { reason: 'provenance_in_verify' },
    });
    expect(b.published()).toBe(false);
  });
});
