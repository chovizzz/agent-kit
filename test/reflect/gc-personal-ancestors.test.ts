/**
 * D3a(验收 1 中):`reflect --gc` 的私有语料路径从受信根(HOME)逐级核对祖先——任何一级是符号链接(含悬空)/ 非目录 → `GC_REFERENCE_SCAN_FAILED`,删零个;
 * 只有某一级明确 `ENOENT` 才算「没有私有仓库」。(末级 `lifecycle` 本身的用例在 `gc-personal.test.ts`。)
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

const runs = async (x: W): Promise<string[]> =>
  (await readDir(path.join(x.w.state, 'reflect'))).map((e) => e.name).sort();
const gc = async (x: W, argv: string[]) => {
  const { ctx, out, err } = ctxFor(x.w, argv);
  const code = await createReflectCommand({ clock: () => NOW }).run({ ...ctx, io: x.io });
  return { code, out: out.join(''), err: err.join('') };
};

const ANCESTORS = [
  '.local',
  '.local/share',
  '.local/share/agent-kit',
  '.local/share/agent-kit/personal',
];

describe('gc 私有语料路径的祖先(验收 1 中)', () => {
  it('gc_personal_ancestor_not_real_dir_deletes_nothing:任一级祖先是悬空符号链接 / 指向真实目录的符号链接 / 普通文件 → 退出 3 GC_REFERENCE_SCAN_FAILED,一个都不删', async () => {
    for (const anc of ANCESTORS) {
      for (const mode of ['dangling', 'live', 'file'] as const) {
        const x = await world();
        const at = path.join(x.home, ...anc.split('/'));
        await safe.mkdirp(x.fx, path.dirname(at), 0o700);
        if (mode === 'dangling') await safe.symlink(x.fx, 'nonexistent-target', at);
        else if (mode === 'file') await safe.writeFile(x.fx, at, 'x');
        else {
          // 指向一棵真实的目录树,树里有空的 lifecycle:穿过链接读不会出错,但路径不受信
          const real = path.join(x.home, 'elsewhere');
          const rest = path.relative(at, x.life);
          await safe.mkdirp(x.fx, path.join(real, rest), 0o700);
          await safe.symlink(x.fx, real, at);
        }
        const r = await gc(x, ['--gc', '--write']);
        expect(r.code, `${anc} ${mode}`).toBe(ExitCode.FAIL_CLOSED);
        expect(r.err, `${anc} ${mode}`).toContain('GC_REFERENCE_SCAN_FAILED');
        expect(await runs(x), `${anc} ${mode}`).toEqual([OLD, OLD2].sort());
      }
    }
  });

  it('gc_personal_ancestor_enoent_is_no_corpus:祖先明确不存在(ENOENT)= 没有私有仓库 → 两个过期 run 都是候选(对照)', async () => {
    for (const anc of ANCESTORS) {
      const x = await world();
      // 只建到 anc 的父目录:anc 本身及其下都不存在
      await safe.mkdirp(x.fx, path.dirname(path.join(x.home, ...anc.split('/'))), 0o700);
      const p = await planReflectGc(x.io, NOW);
      expect(p.candidates.map((c) => c.runId).sort(), anc).toEqual([OLD, OLD2].sort());
    }
  });
});
