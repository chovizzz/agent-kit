/**
 * ED1 夹具(D3d;W0-40 第 11 条):真 `assembleWorkerStage`(**仅两个测试缝** `phase = 1`、`wired = RSI_ASSEMBLY_CAPS`)+ 真 `RsiStore` + 真 git + 假 HOME。
 * 世界 = `makeA4World`(假 HOME / 三个项目根 / 与盐一致的 `projects.json` / 已确认状态 / 快照清单)+ 本文件补齐:
 *  - `[rsi.auto] enabled = true`(`resolveAutoConfig` ok 且 enabled);
 *  - 合法 `kit.toml`(过 `KitConfigSchema`:kit / agents / channels)且配齐 claude / pi / codex 三个 `[budget.<agent>]`(`renderLevels` 的前提,缺任一 → 闸 internal);
 *  - 一个暂存 run(rule 类提案:`kind = practice`、`volatility = stable`,不涉踩坑)+ `counts.json.staged` 登记;证据信号写进信号库,项目归属 = 采集中(P);
 *  - ≥ 4 个观测会话(假 HOME 的 claude 根,cwd = 采集中项目根):其中 2 个含「同名工具失败后重试」(命中 `signature = tool:Bash`),命中率落在 G6 的 2..50%;
 *  - 候选文本不含夹具项目目录名(G4 `project_name` 检查)。
 * 时钟:每轮 `now` 可单独给(L0 到期 = 距上次 ≥ 6 小时),`runRound(w, nowMs)` 之间推进。
 * 本夹具**不调用被测闸 / 步骤**;期望值由测试手写。
 */
import { runSync } from '../../../src/io/exec.js';
import * as path from 'node:path';
import { stringify } from 'yaml';
import { vi } from 'vitest';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import { assembleWorkerStage, bindWorkerPersonal } from '../../../src/rsi/assemble-worker.js';
import { PERSONAL_REPO_REL } from '../../../src/rsi/personal/home-state.js';
import type { PersonalRound } from '../../../src/rsi/personal/stage/types.js';
import { runWorker, type RsiWorkerRunDeps } from '../../../src/rsi/worker.js';
import { makeA4World, type A4World } from '../a4-fixture.js';
import { claudeLine, jl, put as putSession, uuid } from '../l0-fixture.js';
import { countsDoc, put, runDirOf, SALT_FP } from '../services-fixture.js';
import { commitSnapshot } from '../../../src/rsi/snapshot.js';
import { withLock } from '../services-fixture.js';
import { sig } from '../../fixtures/reflect/world.js';
import { staged as stagedProposal } from '../personal/w3-fixture.js';

export const T1 = Date.parse('2026-11-10T12:00:00.000Z');
/** 第二个 L0 到期轮:距上次 ≥ 6 小时 */
export const T2 = T1 + 7 * 60 * 60 * 1000;
export const RUN_ID = 'run-20261105T000000Z-abc';
export const ATOM_ID = 'run-tests-after-install';

export interface Ed1World {
  w: A4World;
  home: string;
  atomId: string;
  evidenceSigs: string[];
}

// 真实合法的 kit.toml(过 `KitConfigSchema`):`prepareBudgetInputsWith` 要 kit.name / version、agents.enabled、channels 与三个 [budget.<agent>]
export const KIT_TOML = `[kit]
name = "ed1-kit"
version = "0.0.1"

[agents]
enabled = ["claude", "pi", "codex"]

[channels.canary.members]

[budget]
enforce = "block"

[budget.claude]
max_bytes = 200000
limit_source = "documented"

[budget.pi]
max_bytes = 200000
limit_source = "documented"

[budget.codex]
max_bytes = 200000
limit_source = "documented"
`;

export interface Ed1Opts {
  /**
   * E1-d:把暂存提案 yaml 撑到超过判官读端口的 64 KiB 上限(`JUDGE_SOURCE_MAX_BYTES`),而创建侧读取(`loadRunEntries`)不设此上限:
   * 判官读端口对「采集中」的 run 读不出提案 = `unreadable` → G8 `judge_indeterminate`(真生产路径,不是测试缝)。
   */
  oversizedProposal?: boolean;
}

export async function makeEd1World(prefix: string, opts: Ed1Opts = {}): Promise<Ed1World> {
  const w = await makeA4World(prefix, {
    noSignals: true,
    rsiExtra: '\n[rsi.auto]\nenabled = true\nprofile = "lite"\n',
  });
  const s = w.s;
  await put(s, path.join(s.f.repo, 'kit.toml'), KIT_TOML, 0o644);

  // 前置(不是夹具能造的):`PresetSource` 经 `loadPayload(resolvePayloadRoot(io.hostEnv, …))` 读**包根**的 `payload/` 与 `integrity.json`(构建产物,不进 git);
  // `hostEnv` 不带 `KIT_PAYLOAD_DIR`(生产如此),所以本世界必须有真构建的 payload:验证机在跑 ED1 之前执行 `tsc -p tsconfig.build.json && node scripts/build-payload.mjs`(steps 里写明)。

  // 证据信号(两个会话、两天;项目归属 = 采集中 cur)
  const mk = (n: number, day: string): ReturnType<typeof sig> => ({
    ...sig({
      project: 'x',
      session: `ed1e${n}`,
      index: n,
      kind: 'tool_result_failed',
      ts: `${day}T08:00:00Z`,
      text: `bash failed ${n}`,
      // 失败信号带工具名 -> 候选签名为 tool:Bash,G6 回放按「Bash 失败后重试」命中(见下方观测会话);无工具名则签名退化成 lesson,6 个会话一个都不命中(g6_too_few)
      badTool: 'Bash',
    }),
    project_key: w.keys.cur,
  });
  const evidence = [mk(1, '2026-11-01'), mk(2, '2026-11-02')];
  const sigFile = path.join(s.state, 'signals', 'claude', '202611.jsonl');
  await put(s, sigFile, `${evidence.map((x) => JSON.stringify(x)).join('\n')}\n`, 0o600);

  // 暂存 run:proposals/<id>.yaml + rules/personal/<atom>.md(内容取 w3-fixture 的 rule 类提案,证据指向上面的信号)
  const sp = stagedProposal({
    atomId: ATOM_ID,
    runId: RUN_ID,
    signals: evidence as never,
  });
  const dir = runDirOf(s, RUN_ID);
  await put(
    s,
    path.join(dir, 'proposals', `${sp.proposal.id}.yaml`),
    stringify(
      opts.oversizedProposal === true
        ? { ...sp.proposal, rationale: `${sp.proposal.rationale} ${'pad '.repeat(17_000)}` }
        : sp.proposal,
      { lineWidth: 0 },
    ),
    0o644,
  );
  await put(s, path.join(dir, 'rules', 'personal', `${ATOM_ID}.md`), sp.ruleText, 0o644);
  await put(
    s,
    path.join(dir, 'report.json'),
    `${JSON.stringify({ run_id: RUN_ID, proposals: 1 })}\n`,
    0o644,
  );
  await put(
    s,
    path.join(s.rsi, 'counts.json'),
    `${JSON.stringify(
      countsDoc(SALT_FP, {
        staged: [{ run_id: RUN_ID, proposals: 1, evidence_keys: [w.keys.cur], tainted: false }],
      }),
    )}\n`,
    0o600,
  );

  // 观测会话:6 个,其中 2 个有「Bash 失败后重试」(命中率 2/6 = 33%)
  const cwd = w.roots.cur;
  const f = { home: s.f.home, fx: s.f.fx };
  const toolUse = (id: string) => ({
    type: 'assistant',
    cwd,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x' } }],
    },
  });
  const toolFail = (id: string) => ({
    type: 'user',
    cwd,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'boom' }],
    },
  });
  for (let i = 1; i <= 6; i++) {
    const ts = (k: number): string => `2026-11-0${i}T00:00:0${k}.000Z`;
    const lines =
      i <= 2
        ? [
            claudeLine(cwd, { timestamp: ts(0) }),
            { ...toolUse(`a${i}`), timestamp: ts(1) },
            { ...toolFail(`a${i}`), timestamp: ts(2) },
            { ...toolUse(`b${i}`), timestamp: ts(3) },
          ]
        : [claudeLine(cwd, { timestamp: ts(0) }), claudeLine(cwd, { timestamp: ts(1) })];
    await putSession(f, 'claude', `p/${uuid(100 + i)}.jsonl`, jl(...lines));
  }
  await withLock(s, (lock) => commitSnapshot(s.io, lock));
  return {
    w,
    home: s.f.home,
    atomId: ATOM_ID,
    evidenceSigs: evidence.map((e) => e.sig_id),
  };
}

export async function withRealHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  vi.stubEnv('KIT_REAL_HOME_OVERRIDE', home);
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

/** 跑一轮真 worker(两个测试缝:phase = 1、wired = RSI_ASSEMBLY_CAPS);返回该轮的个人轮结果 */
export async function runRound(
  e: Ed1World,
  nowMs: number,
): Promise<{ rounds: PersonalRound[]; outcome: string }> {
  const real = assembleWorkerStage({
    phase: 1,
    wired: new Set<string>(RSI_ASSEMBLY_CAPS),
  });
  const rounds: PersonalRound[] = [];
  const stage = {
    eligible: () => real.eligible(),
    run: async (ctx: Parameters<typeof real.run>[0]) => {
      const r = await real.run(ctx);
      rounds.push(r);
      return r;
    },
    safetyFallback: (ctx: Parameters<typeof real.safetyFallback>[0]) => real.safetyFallback(ctx),
  };
  const deps: RsiWorkerRunDeps = {
    env: e.w.env,
    writeAudit: () => undefined,
    now: () => new Date(nowMs),
    nowMs: () => nowMs,
    personal: bindWorkerPersonal(stage),
  };
  const r = await withRealHome(e.home, () => runWorker(deps));
  return { rounds, outcome: r.kind === 'ran' ? r.outcome : r.kind };
}

// ---------- 真私有仓库的只读观察(测试自己的 git;经 runSync,其 env 白名单只许 GIT_* / HOME / LANG…,不许传 PATH) ----------
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
export const repoDirOf = (e: Ed1World): string =>
  path.join(e.home, ...PERSONAL_REPO_REL.split('/'));
function gitRaw(e: Ed1World, args: readonly string[]): ReturnType<typeof runSync> {
  return runSync(e.w.s.io, 'git', ['--git-dir', path.join(repoDirOf(e), '.git'), ...args], {
    env: GIT_ENV,
  });
}
export function gitIn(e: Ed1World, args: readonly string[]): string {
  const r = gitRaw(e, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败:${r.status} ${r.stderr}`);
  return r.stdout.replace(/\n$/, '');
}
/**
 * HEAD 树里的 lifecycle 记录文件名(`lifecycle/<id>.json`)。只有**明确识别出的未出生分支**才返回 null:
 * `rev-parse --verify -q HEAD` 以退出码 1 且 stderr 为空失败(= HEAD 引用的分支不存在),`symbolic-ref HEAD` 可读为 `refs/heads/*`,且 `for-each-ref` 成功并为空。
 * 其余任何失败(退出码 ≠ 0 / 1、有 stderr、symbolic-ref 失败、for-each-ref 失败或非空)一律**抛错**(读失败不得折叠成「没有记录」)。
 */
export function lifecycleFiles(e: Ed1World): string[] | null {
  const head = gitRaw(e, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (head.status !== 0) {
    if (head.status !== 1 || head.stderr !== '')
      throw new Error(`git rev-parse HEAD 读失败(非未出生分支):${head.status} ${head.stderr}`);
    if (!/^refs\/heads\//.test(gitIn(e, ['symbolic-ref', '-q', 'HEAD'])))
      throw new Error('HEAD 不是指向分支的符号引用');
    if (gitIn(e, ['for-each-ref']) !== '') throw new Error('仓库有 ref 但 HEAD 不可解析');
    return null;
  }
  return gitIn(e, ['ls-tree', '-r', '--name-only', 'HEAD'])
    .split('\n')
    .filter((n) => n.startsWith('lifecycle/'));
}
export function recordOf(e: Ed1World, file: string): Record<string, unknown> {
  return JSON.parse(gitIn(e, ['show', `HEAD:${file}`])) as Record<string, unknown>;
}
