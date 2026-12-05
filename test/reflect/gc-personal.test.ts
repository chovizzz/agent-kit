/**
 * D3a(owner 2026-12-04 定):`reflect --gc` 的引用语料含私有仓库权威记录(`<HOME>/.local/share/agent-kit/personal/lifecycle/*.json`)的 `source_proposal.run_id`。
 * 假 HOME 经 `KIT_REAL_HOME_OVERRIDE` 注入(与 KIT_TMP 同级,不是它的上级);读失败 → `GC_REFERENCE_SCAN_FAILED`,什么都不删。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReflectCommand } from '../../src/commands/reflect.js';
import { ExitCode } from '../../src/contracts/exit-codes.js';
import { createIoContext, type IoContext } from '../../src/io/paths.js';
import { readDir } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { planReflectGc } from '../../src/reflect/gc-plan.js';
import { ctxFor, newR5World, type R5World } from '../commands/r5-world.js';
import { makeTempDir, REPO_ROOT } from '../helpers/tmp.js';

const NOW = new Date('2026-10-22T00:00:00Z');
const OLD = 'run-20260801T000000Z-aaaaaa';
const OLD2 = 'run-20260701T000000Z-a2a2a2';
const ID = 'ra_0123456789ab';

const report = (runId: string): string =>
  `${JSON.stringify({
    run_id: runId,
    mode: 'llm',
    signals_loaded: 3,
    signals_dropped: { schema: 0, residual: 0, external_excerpt_forced: 0 },
    clusters: 1,
    evidence_sent: 1,
    prompt_bytes: 10,
    prompt_sha256: null,
    input_digest: null,
    backend: null,
    calls_made: 1,
    calls_limit: 1,
    outcome: 'no_proposals',
    rejected: {},
    staged: [],
    observations_n: 0,
  })}\n`;

interface W {
  w: R5World;
  io: IoContext;
  home: string;
  life: string;
  /** 可写 home 的 ctx(只用来摆文件;gc 用的 io 另带 KIT_REAL_HOME_OVERRIDE) */
  fx: IoContext;
}

async function world(): Promise<W> {
  const w = await newR5World({ signals: null });
  const { dir: home, ctx: fx } = await makeTempDir('gcp-home-');
  const io = createIoContext({
    cwd: REPO_ROOT,
    root: w.repo.dir,
    env: {
      KIT_TMP: w.parent,
      KIT_STATE_DIR: w.state,
      PATH: '/usr/bin:/bin',
      KIT_REAL_HOME_OVERRIDE: home,
    },
  });
  if (io.hostEnv['HOME'] !== home) throw new Error('fixture: 假 HOME 未生效');
  for (const r of [OLD, OLD2]) {
    const dir = path.join(w.state, 'reflect', r);
    await safe.mkdirp(io, dir, 0o700);
    await safe.writeFile(io, path.join(dir, 'report.json'), report(r), { mode: 0o600 });
  }
  return {
    w,
    io,
    home,
    fx,
    life: path.join(home, '.local', 'share', 'agent-kit', 'personal', 'lifecycle'),
  };
}

const putLife = async (x: W, name: string, text: string): Promise<void> => {
  await safe.mkdirp(x.fx, x.life, 0o700);
  await safe.writeFile(x.fx, path.join(x.life, name), text);
};
const runs = async (x: W): Promise<string[]> =>
  (await readDir(path.join(x.w.state, 'reflect'))).map((e) => e.name).sort();
const gc = async (x: W, argv: string[]) => {
  const { ctx, out, err } = ctxFor(x.w, argv);
  const code = await createReflectCommand({ clock: () => NOW }).run({ ...ctx, io: x.io });
  return { code, out: out.join(''), err: err.join('') };
};

describe('gc 引用语料含私有仓库记录', () => {
  it('对照:无私有仓库(ENOENT)→ 两个过期 run 都是候选', async () => {
    const x = await world();
    const p = await planReflectGc(x.io, NOW);
    expect(p.candidates.map((c) => c.runId).sort()).toEqual([OLD, OLD2].sort());
  });

  it('gc_keeps_run_referenced_by_personal_lifecycle:私有记录的 source_proposal.run_id 引用的 run 保留(reason=referenced),未引用的照删', async () => {
    const x = await world();
    await putLife(
      x,
      `${ID}.json`,
      JSON.stringify({ id: ID, source_proposal: { run_id: OLD, proposal_id: 'p-1' } }),
    );
    const dry = await gc(x, ['--gc']);
    expect(dry.code).toBe(ExitCode.OK);
    expect(dry.out).toContain(`keep run=${OLD} reason=referenced`);
    expect(dry.out).toContain(`would_delete run=${OLD2}`);
    const wr = await gc(x, ['--gc', '--write']);
    expect(wr.code).toBe(ExitCode.OK);
    expect(await runs(x)).toEqual([OLD]);
  });

  it('gc_personal_corpus_unreadable_deletes_nothing:lifecycle 是符号链接 / 含非常规条目 / 不是目录 → 退出 3 GC_REFERENCE_SCAN_FAILED,一个都不删', async () => {
    for (const mode of ['symlink-dir', 'dangling-entry', 'not-a-dir'] as const) {
      const x = await world();
      await safe.mkdirp(x.fx, path.dirname(x.life), 0o700);
      if (mode === 'symlink-dir') await safe.symlink(x.fx, x.home, x.life);
      else if (mode === 'not-a-dir') await safe.writeFile(x.fx, x.life, 'x');
      else {
        await safe.mkdirp(x.fx, x.life, 0o700);
        await safe.symlink(x.fx, 'nonexistent-target', path.join(x.life, `${ID}.json`));
      }
      const r = await gc(x, ['--gc', '--write']);
      expect(r.code, mode).toBe(ExitCode.FAIL_CLOSED);
      expect(r.err, mode).toContain('GC_REFERENCE_SCAN_FAILED');
      expect(await runs(x), mode).toEqual([OLD, OLD2].sort());
    }
  });

  it('损坏的(非 JSON)私有记录文本里出现 run_id 仍算引用(超集,宁可少删)', async () => {
    const x = await world();
    await putLife(x, `${ID}.json`, `{broken ${OLD2}`);
    const p = await planReflectGc(x.io, NOW);
    expect(p.candidates.map((c) => c.runId)).toEqual([OLD]);
    expect(p.kept.find((k) => k.runId === OLD2)?.reason).toBe('referenced');
  });

  it('HOME 不是绝对路径 → fail-closed(不静默当作没有私有仓库)', async () => {
    const x = await world();
    const bad = { ...x.io, hostEnv: { ...x.io.hostEnv, HOME: 'relative/home' } } as IoContext;
    await expect(planReflectGc(bad, NOW)).rejects.toMatchObject({
      code: 'GC_REFERENCE_SCAN_FAILED',
    });
  });
});
