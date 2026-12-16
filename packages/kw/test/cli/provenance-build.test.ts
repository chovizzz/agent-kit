import { describe, expect, it } from 'vitest';
import {
  approveAndConstruct,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { EXTRACT_SYSTEM } from '../../src/model/extract.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { createProvenance } from '../../src/model/provenance.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';

/**
 * 组合根接线的正向用例(§19.16):真 `Provenance` 经 `wirePipeline` 同时到达管线闸、抽取器与判定器,整次构建走得通。
 * 三处任一漏接都会 fail-closed(请求形状与装配开关不符 -> 拒),不会泄漏,但构建跑不完——这里让它在合成语料上就暴露。
 */
describe('wirePipeline 带来源标签的整次构建', () => {
  const build = async (mode: 'null' | 'full' | 'empty-lock') => {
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
    const provenance =
      mode === 'null'
        ? null
        : createProvenance({
            grantSha256: sha256Hex('grant'),
            corpusSha256: sha256Hex('corpus'),
            files: mode === 'full' ? files : new Map(),
            templates: { extract_system: EXTRACT_SYSTEM, verify_system: JUDGE_SYSTEM },
          });
    const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
    const { deps } = wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`, {
      source: sourceReaderOf(e.host, false),
      outbound: { scan: () => [] },
      provenance,
    });
    return runBuild(deps, {});
  };
  it('带来源与不带来源的构建结果一致(事实数 > 0,零失败块)', async () => {
    const bare = await build('null');
    const tagged = await build('full');
    expect(tagged.counts.facts).toBeGreaterThan(0);
    expect(tagged.failed_chunks).toBe(0);
    expect(tagged.counts).toEqual(bare.counts);
    expect(tagged.gaps).toEqual(bare.gaps);
  });
  it('锁内没有任何文件:全部块失败,构建不发布', async () => {
    await expect(build('empty-lock')).rejects.toMatchObject({ code: expect.any(String) });
  });
});
