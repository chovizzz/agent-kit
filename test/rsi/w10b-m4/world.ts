/**
 * W10b M4 的整机夹具:ED1 世界(真 git、真存储核、假 HOME)加已准入的 pi 与托管登记表,跑到候选进入 shadow、「下一轮就会授予」为止。
 * worker 走生产入口,只用 `assembleWorkerStage` 已有的两个测试缝;判官来源是暂存目录里的真提案文件。不调用被测判定。
 */
import * as path from 'node:path';
import { parse, stringify } from 'yaml';
import { vi } from 'vitest';
import { ProposalSchema } from '../../../src/contracts/proposal.js';
import type { CandidateWorkingCopy } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { chmod, mkdirp } from '../../../src/io/safe-fs.js';
import { ruleSha256 } from '../../../src/lifecycle/rule-hash.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { productionAutoPorts, productionGitSpawn } from '../../../src/rsi/auto/deps.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import { resolveWiredGitPath } from '../../../src/rsi/auto/git-path.js';
import type { AutoStatusDoc } from '../../../src/rsi/auto/read/status.js';
import { makeWriteHandlers } from '../../../src/rsi/auto/write/index.js';
import type { WritePorts } from '../../../src/rsi/auto/write/ports.js';
import { makeUserMarkerPort } from '../../../src/rsi/canary/pause-marker.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { runConfirm } from '../../../src/rsi/confirm.js';
import { rsiDir } from '../../../src/rsi/rsi-dir.js';
import { ctxOf, recommit, rewriteCfg, type A4World } from '../a4-fixture.js';
import { adm } from '../canary/w5-fixture.js';
import {
  ATOM_ID,
  RUN_ID,
  T1,
  T2,
  gitIn,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  withRealHome,
  type Ed1World,
} from '../d3d/ed1-fixture.js';
import { sig } from '../../fixtures/reflect/world.js';
import { claudeLine, jl, put as putSession, uuid } from '../l0-fixture.js';
import { spawnedJudged } from '../personal/judge-fixture.js';
import { staged } from '../personal/w3-fixture.js';
import { put, rm, runDirOf } from '../services-fixture.js';
import { piAdmitted } from '../w10b-m3/fixture.js';
import { HOUR, piSource, putAdmission, putPi, round, type RoundOpts } from '../w10b-m3/world.js';
import { PAYLOAD_SHA } from './fixture.js';

/** 采集轮:worker 一轮里个人步先于 L0,新会话要先被这一轮的 L0 采进库,下一轮的个人步才数得到 */
export const T_COLLECT = T2 + 7 * HOUR;
/** 准备轮(T1、T2)与采集轮之后的各轮;L0 每轮都到期 */
export const T3 = T_COLLECT + 7 * HOUR;
export const T4 = T3 + 7 * HOUR;
export const T5 = T4 + 7 * HOUR;
export const T6 = T5 + 7 * HOUR;
export const T7 = T6 + 7 * HOUR;

const stateFile = (w: A4World, name: string): string => path.join(w.s.rsi, name);
export async function canaryText(e: Ed1World): Promise<string | null> {
  const f = stateFile(e.w, 'canary.json');
  return (await exists(f)) ? readText(f) : null;
}
export const pause = (e: Ed1World): Promise<void> =>
  put(e.w.s, stateFile(e.w, 'AUTO_PAUSE'), '', 0o600);
/** 在一轮之内用夹具的写出口:`round` 期间真实 HOME 被指到假 HOME,写出口会拒绝写它;只在这一次写的前后换回去 */
export async function writeInRound(e: Ed1World, write: () => Promise<void>): Promise<void> {
  const key = 'KIT_REAL_HOME_OVERRIDE';
  vi.stubEnv(key, undefined);
  try {
    await write();
  } finally {
    vi.stubEnv(key, e.home);
  }
}
export const pauseInRound = (e: Ed1World): Promise<void> => writeInRound(e, () => pause(e));
export const stateText = (e: Ed1World): Promise<string> => readText(stateFile(e.w, 'state.json'));
export const putState = (e: Ed1World, text: string): Promise<void> =>
  put(e.w.s, stateFile(e.w, 'state.json'), text, 0o600);
export const unpause = (e: Ed1World): Promise<void> => rm(e.w.s, stateFile(e.w, 'AUTO_PAUSE'));

const syncLedger = (e: Ed1World): string =>
  path.join(e.home, '.local/state/agent-kit/sync/ledger.json');
export const putSyncLedger = (e: Ed1World, text?: string): Promise<void> =>
  put(
    e.w.s,
    syncLedger(e),
    text ??
      canonicalJson({
        schema_version: 1,
        kit_version: '0.0.1',
        payload_sha256: PAYLOAD_SHA,
        entries: [],
      }),
    0o600,
  );
export const dropSyncLedger = (e: Ed1World): Promise<void> => rm(e.w.s, syncLedger(e));
export const admitPi = (e: Ed1World): Promise<void> =>
  putAdmission(e.w, canonicalJson(adm(piAdmitted(), 'pi')));

/** 一个观测会话(采集中项目);`tool` 给出时含一对「该工具失败后重试」= 命中签名 `tool:<name>` */
async function putObserved(e: Ed1World, n: number, atMs: number, tool: string | null) {
  const cwd = e.w.roots.cur;
  const at = (k: number): string => new Date(atMs + k * 1000).toISOString();
  const use = (id: string, k: number) => ({
    type: 'assistant',
    cwd,
    timestamp: at(k),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: tool, input: { command: 'x' } }],
    },
  });
  const fail = (id: string, k: number) => ({
    type: 'user',
    cwd,
    timestamp: at(k),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'boom' }],
    },
  });
  const first = claudeLine(cwd, { timestamp: at(0) });
  const lines =
    tool === null
      ? [first, claudeLine(cwd, { timestamp: at(1) })]
      : [first, use(`a${n}`, 1), fail(`a${n}`, 2), use(`b${n}`, 3)];
  const home = { home: e.home, fx: e.w.s.f.fx };
  await putSession(home, 'claude', `p/${uuid(n)}.jsonl`, jl(...lines));
}

/** 在 `fromMs` 之后每 5 分钟放一个会话:共 `sessions` 个,前几个按 `hits` 依次命中对应工具。会话编号从 `first` 起,由调用方保证不重复 */
export async function observe(
  e: Ed1World,
  o: { first: number; fromMs: number; sessions: number; hits: Record<string, number> },
): Promise<void> {
  const tools = Object.entries(o.hits).flatMap(([t, n]) => Array.from({ length: n }, () => t));
  for (let i = 0; i < o.sessions; i++) {
    await putObserved(e, o.first + i, o.fromMs + (i + 1) * 5 * 60_000, tools[i] ?? null);
  }
}

/** 进入 shadow 之后放一批会话,并跑一轮把它们采进库(这一轮的个人步还数不到,候选不动) */
export async function collectShadow(
  e: Ed1World,
  seen: { sessions: number; hits: Record<string, number> },
  o: RoundOpts = {},
): Promise<void> {
  await observe(e, { first: 200, fromMs: T2, ...seen });
  await round(e.w, T_COLLECT, o);
}

export const SECOND_RUN = 'run-20261106T000000Z-def';
const SECOND_ATOM = 'quote-search-patterns';
/** 再放一个暂存提案:另一种工具的失败,正文、标题与第一条不同 */
export async function stageSecond(e: Ed1World): Promise<void> {
  const s = e.w.s;
  const mk = (n: number, day: string) => ({
    ...sig({
      project: 'x',
      session: `second${n}`,
      index: n,
      kind: 'tool_result_failed',
      ts: `${day}T08:00:00Z`,
      text: `grep failed ${n}`,
      badTool: 'Grep',
    }),
    project_key: e.w.keys.cur,
  });
  const evidence = [mk(1, '2026-11-03'), mk(2, '2026-11-04')];
  const sigFile = path.join(s.state, 'signals', 'claude', '202611.jsonl');
  const lines = evidence.map((x) => `${JSON.stringify(x)}\n`).join('');
  await put(s, sigFile, `${await readText(sigFile)}${lines}`, 0o600);
  const atomId = SECOND_ATOM;
  const sp = staged({
    atomId,
    runId: SECOND_RUN,
    title: '搜索模式要加引号',
    body: {
      do: '把搜索模式放进单引号再传给检索工具。',
      why: '未加引号的括号和星号会被外壳提前展开。',
      verify: '检索命令返回匹配行而不是语法错误。',
    },
    signals: evidence as never,
  });
  const dir = runDirOf(s, SECOND_RUN);
  await put(
    s,
    path.join(dir, 'proposals', `${sp.proposal.id}.yaml`),
    stringify(spawnedJudged({ verdict: 'accept', ruleSha: ruleSha256(sp.ruleText) }, sp.proposal), {
      lineWidth: 0,
    }),
    0o644,
  );
  await put(s, path.join(dir, 'rules', 'personal', `${atomId}.md`), sp.ruleText, 0o644);
  await put(
    s,
    path.join(dir, 'report.json'),
    `${JSON.stringify({ run_id: SECOND_RUN, proposals: 1 })}\n`,
    0o644,
  );
  const countsFile = stateFile(e.w, 'counts.json');
  const counts = JSON.parse(await readText(countsFile)) as { staged: unknown[] };
  counts.staged.push({
    run_id: SECOND_RUN,
    proposals: 1,
    evidence_keys: [e.w.keys.cur],
    tainted: false,
  });
  await put(s, countsFile, `${JSON.stringify(counts)}\n`, 0o600);
  await recommit(e.w);
}

const RATIONALE = '同一类失败在多个会话里重复出现。';
/** 重写暂存提案(缺省是第一条):带一条有效的判官记录,或撑过判官读端口的大小上限(读不出) */
export async function judgeSource(
  e: Ed1World,
  how: 'accept' | 'reject' | 'oversized',
  which: 'first' | 'second' = 'first',
) {
  const [runId, atomId] = which === 'first' ? [RUN_ID, ATOM_ID] : [SECOND_RUN, SECOND_ATOM];
  const dir = runDirOf(e.w.s, runId);
  const file = path.join(dir, 'proposals', '2026-11-05-001.yaml');
  const now = ProposalSchema.parse(parse(await readText(file)));
  const rule = await readText(path.join(dir, 'rules', 'personal', `${atomId}.md`));
  const next =
    how === 'oversized'
      ? { ...now, rationale: `${RATIONALE} ${'pad '.repeat(17_000)}` }
      : spawnedJudged(
          { verdict: how, ruleSha: ruleSha256(rule) },
          { ...now, rationale: RATIONALE },
        );
  await put(e.w.s, file, stringify(next, { lineWidth: 0 }), 0o644);
  await recommit(e.w);
}

export interface CandidateRow {
  id: string;
  content_sha256: string;
  lifecycle: string;
  deploy: Record<string, string>;
  rollback: { phase: string } | null;
  target_paths: string[];
  source_proposal: { run_id: string } | null;
}
export const records = (e: Ed1World): CandidateRow[] =>
  (lifecycleFiles(e) ?? []).map((f) => recordOf(e, f) as unknown as CandidateRow);
/** 由指定 run 产生的那条记录;没有 = `undefined` */
export const recordFrom = (e: Ed1World, runId: string): CandidateRow | undefined =>
  records(e).find((r) => r.source_proposal?.run_id === runId);
const workingFile = (e: Ed1World, id: string): string =>
  stateFile(e.w, path.join('candidates', `${id}.json`));
export const shadowOf = async (e: Ed1World, id: string): Promise<CandidateWorkingCopy['shadow']> =>
  (JSON.parse(await readText(workingFile(e, id))) as CandidateWorkingCopy).shadow;
/** 删掉工作副本(派生状态,下一轮由权威记录重建) */
export async function dropWorkingCopy(e: Ed1World, id: string): Promise<void> {
  await rm(e.w.s, workingFile(e, id));
  await recommit(e.w);
}
/** 熔断标记的原因;没有标记 = `null` */
export async function breakerReason(e: Ed1World): Promise<string | null> {
  const f = stateFile(e.w, 'AUTO_PAUSE_BREAKER');
  return (await exists(f)) ? (JSON.parse(await readText(f)) as { reason: string }).reason : null;
}
export function theRecord(e: Ed1World): CandidateRow {
  const files = lifecycleFiles(e) ?? [];
  if (files.length !== 1) throw new Error(`应恰有一条候选记录:${files.length}`);
  return recordOf(e, files[0] as string) as unknown as CandidateRow;
}
/** HEAD 的树里有没有这条记录的原子文件 */
export const atomInHead = (e: Ed1World, r: CandidateRow): boolean =>
  gitIn(e, ['ls-tree', '-r', '--name-only', 'HEAD'])
    .split('\n')
    .includes(r.target_paths[0] as string);
/** HEAD 里候选文件的正文段(从第一个段标记到结尾,去掉末尾空白) */
export function headBody(e: Ed1World): string {
  const t = gitIn(e, ['show', `HEAD:${theRecord(e).target_paths[0]}`]);
  return t.slice(t.indexOf('**做**')).trimEnd();
}

/** 真 `rsi auto resume`(生产写侧装配 + 真命令);`headReadable: false` = 私有仓库的 HEAD 读不出 */
export async function resumeAuto(e: Ed1World, nowMs: number, headReadable: boolean) {
  const { io } = e.w.s;
  const now = (): Date => new Date(nowMs);
  const cfg = await loadRsiConfig({ home: e.home });
  if (cfg.status !== 'on') throw new Error(`rsi config off (${cfg.reason})`);
  const a = await assembleWriteAdapters({
    io,
    home: e.home,
    repoPath: cfg.repo,
    cfg,
    env: e.w.env,
    now,
    phase: 2,
    gitSpawn: productionGitSpawn,
    ...(headReadable ? { gitPath: () => resolveWiredGitPath() } : {}),
  });
  const ports: WritePorts = {
    ...a.ports,
    config: async () => ({ rsiOn: true }),
    userMarker: async () => makeUserMarkerPort(io, await rsiDir(io), now),
    outputForbidden: [],
  };
  const out = { o: '', e: '' };
  const ctx = { ...ctxOf(e.w, ['resume'], out), isTty: true };
  const code = await withRealHome(e.home, () =>
    runAutoFamily('auto', ctx, { phase: 2, write: makeWriteHandlers(async () => ports) }),
  );
  return { code, out: out.o, err: out.e };
}

/** 真 `rsi auto status` 的两种输出(生产只读装配) */
export async function autoStatus(
  e: Ed1World,
  nowMs: number,
): Promise<{ doc: AutoStatusDoc; text: string }> {
  const run = async (argv: string[]): Promise<string> => {
    const out = { o: '', e: '' };
    const code = await withRealHome(e.home, () =>
      runAutoFamily('auto', ctxOf(e.w, argv, out), {
        phase: 2,
        ports: async (ctx) => ({ ...(await productionAutoPorts(ctx)), now: () => new Date(nowMs) }),
      }),
    );
    if (code !== 0) throw new Error(`auto status 退 ${code}:${out.e}`);
    return out.o;
  };
  return {
    doc: JSON.parse(await run(['status', '--json'])) as AutoStatusDoc,
    text: await run(['status']),
  };
}

/** 重写用户配置里的策略项(其余同 `makeEd1World`);`exclude` 缺省 = 只排除 `ex`,与建世界时相同 */
export const setPolicy = (
  e: Ed1World,
  o: { exclude?: readonly string[]; agents?: readonly string[]; overlay?: string },
): Promise<void> =>
  rewriteCfg(e.w, {
    exclude: o.exclude,
    rsiExtra: [
      ...(o.agents === undefined ? [] : [`agents = ${JSON.stringify(o.agents)}`]),
      ...(o.overlay === undefined ? [] : [`overlay = ${JSON.stringify(o.overlay)}`]),
      '[rsi.auto]\nenabled = true\nprofile = "lite"\n',
    ].join('\n'),
  });
/**
 * 把确认记录补成「用户确认的就是现在这份配置」:世界的确认记录是在写排除项之前造的(`exclude_hashes` 为空),不补的话放宽排除项不会使它失效。
 * 只改确认记录里的策略字段,`state.json` 其余部分不动。
 */
export async function confirmedAsIs(e: Ed1World): Promise<void> {
  const cfg = await loadRsiConfig({ home: e.home });
  if (cfg.status !== 'on') throw new Error(`rsi config off (${cfg.reason})`);
  const policy = await buildRsiPolicy(cfg);
  const file = path.join(e.w.s.rsi, 'state.json');
  const doc = JSON.parse(await readText(file)) as { confirm: object };
  const confirm = {
    ...doc.confirm,
    exclude_hashes: policy.exclude_hashes,
    policy_fp: policyFingerprint(policy),
  };
  await put(e.w.s, file, JSON.stringify({ ...doc, confirm }), 0o600);
}
/** 真 `rsi confirm`,在终端里回答 yes;返回标准输出的最后一行 */
export async function confirmPolicy(e: Ed1World, nowMs: number): Promise<string> {
  const out = { o: '', e: '' };
  const ctx = { ...ctxOf(e.w, [], out), isTty: true, readLine: async () => 'yes' };
  const code = await withRealHome(e.home, () => runConfirm(ctx, { now: () => new Date(nowMs) }));
  if (code !== 0) throw new Error(`rsi confirm 退 ${code}:${out.e}`);
  return out.o.trimEnd().split('\n').at(-1) as string;
}

/** 两轮之后:仓库已建、候选在 shadow */
export async function shadowWorld(prefix: string, o: RoundOpts = {}): Promise<Ed1World> {
  const e = await makeEd1World(prefix);
  const ext = path.join(e.home, '.pi', 'agent', 'extensions');
  await mkdirp(e.w.s.f.fx, ext, 0o755);
  for (const d of ['.pi', '.pi/agent', '.pi/agent/extensions']) {
    await chmod(e.w.s.f.fx, path.join(e.home, d), 0o755);
  }
  await putPi(e.w, piSource('canary'));
  await admitPi(e);
  await putSyncLedger(e);
  await judgeSource(e, 'accept');
  for (const at of [T1, T2]) {
    const r = await round(e.w, at, o);
    const faults = r.rounds.flatMap((x) => x.faults);
    if (r.rounds.length !== 1 || faults.length > 0) {
      throw new Error(`准备轮应恰跑一轮且无故障:${r.rounds.length} ${JSON.stringify(faults)}`);
    }
  }
  return e;
}
