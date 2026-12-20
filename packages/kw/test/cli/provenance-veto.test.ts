import { describe, expect, it } from 'vitest';
import {
  approveAndConstruct,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import { cliEnv } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import { settled } from '../helpers/settled.js';

/** 来源标签拒绝的 verify 调用同样否决发布(M-S53B-PROVENANCE-VETO);对外仍是既有 E_BUDGET_VETO 形态,不新增外部错误。 */
describe('verify 阶段的 provenance 拒绝 -> E_BUDGET_VETO(provenance_in_verify)', () => {
  const assemble = async (e: CliEnv, verifyDenials: string[]) => {
    const cfg = await e.cfg();
    const approved = await approveAndConstruct(cfg, e.host);
    const guard = guardOf(cfg, e.host);
    await guard.createPrivateDir(cfg.paths.data_dir);
    await guard.createPrivateDir(cfg.storage.local.root);
    await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
    const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
    const { deps } = wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`, {
      source: sourceReaderOf(e.host, false),
      outbound: { scan: () => [] },
      provenance: null, // 拒绝由下面的 denials 注入;本组只测否决映射
      attempt: null,
    });
    return {
      ...deps,
      denials: { ...deps.denials, verify: () => verifyDenials as never },
    };
  };
  it('对照:无拒绝 -> 构建成功', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    expect(await settled(runBuild(await assemble(e, []), {}))).toMatchObject({ ok: true });
  });
  it('verify 阶段记到 provenance 拒绝 -> 否决发布', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    const current = `${cfg.storage.local.root}/current`;
    const before = e.mem.exists(current) ? e.mem.readText(current) : null;
    expect(await settled(runBuild(await assemble(e, ['provenance']), {}))).toMatchObject({
      ok: false,
      code: 'E_BUDGET_VETO',
      detail: { reason: 'provenance_in_verify' },
    });
    // 否决发生在发布之前:current 不变(未发布)
    expect(e.mem.exists(current) ? e.mem.readText(current) : null).toBe(before);
  });
  it('verify 阶段记到 attempt 拒绝(§19.26-w4)-> 同口径否决发布,对外仍是 E_BUDGET_VETO(attempt_in_verify)', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    const current = `${cfg.storage.local.root}/current`;
    const before = e.mem.exists(current) ? e.mem.readText(current) : null;
    expect(await settled(runBuild(await assemble(e, ['attempt']), {}))).toMatchObject({
      ok: false,
      code: 'E_BUDGET_VETO',
      detail: { reason: 'attempt_in_verify' },
    });
    expect(e.mem.exists(current) ? e.mem.readText(current) : null).toBe(before);
  });
});
