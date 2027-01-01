/**
 * W10b M4 的整机夹具:ED1 世界(真 git、真存储核、假 HOME)加已准入的 pi、托管登记表与足够的观测会话,跑到「下一轮就会授予」为止。
 * worker 走生产入口,只用 `assembleWorkerStage` 已有的两个测试缝;判官来源是暂存目录里的真提案文件。不调用被测判定。
 */
import * as path from 'node:path';
import { parse, stringify } from 'yaml';
import { ProposalSchema } from '../../../src/contracts/proposal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { chmod, mkdirp } from '../../../src/io/safe-fs.js';
import { ruleSha256 } from '../../../src/lifecycle/rule-hash.js';
import { recommit, type A4World } from '../a4-fixture.js';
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
  type Ed1World,
} from '../d3d/ed1-fixture.js';
import { claudeLine, jl, put as putSession, uuid } from '../l0-fixture.js';
import { spawnedJudged } from '../personal/judge-fixture.js';
import { put, rm, runDirOf } from '../services-fixture.js';
import { piAdmitted } from '../w10b-m3/fixture.js';
import { HOUR, piSource, putAdmission, putPi, round } from '../w10b-m3/world.js';
import { PAYLOAD_SHA } from './fixture.js';

/** 会话进计数库的那一轮 */
export const T3 = T2 + 7 * HOUR;
/** 条件齐全后的第一轮:推进到 canary 并授予 */
export const T4 = T3 + 7 * HOUR;
export const T5 = T4 + 7 * HOUR;
export const T6 = T5 + 7 * HOUR;

const stateFile = (w: A4World, name: string): string => path.join(w.s.rsi, name);
export async function canaryText(e: Ed1World): Promise<string | null> {
  const f = stateFile(e.w, 'canary.json');
  return (await exists(f)) ? readText(f) : null;
}
export const pause = (e: Ed1World): Promise<void> =>
  put(e.w.s, stateFile(e.w, 'AUTO_PAUSE'), '', 0o600);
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

/** 重写暂存提案:带一条有效的判官记录,或撑过判官读端口的大小上限(读不出) */
export async function judgeSource(e: Ed1World, how: 'accept' | 'reject' | 'oversized') {
  const dir = runDirOf(e.w.s, RUN_ID);
  const file = path.join(dir, 'proposals', '2026-11-05-001.yaml');
  const now = ProposalSchema.parse(parse(await readText(file)));
  const rule = await readText(path.join(dir, 'rules', 'personal', `${ATOM_ID}.md`));
  const next =
    how === 'oversized'
      ? { ...now, rationale: `${now.rationale} ${'pad '.repeat(17_000)}` }
      : spawnedJudged({ verdict: how, ruleSha: ruleSha256(rule) }, now);
  await put(e.w.s, file, stringify(next, { lineWidth: 0 }), 0o644);
  await recommit(e.w);
}

/** 进入 shadow 之后开始的 22 个会话,其中 4 个含「Bash 失败后重试」 */
async function observed(e: Ed1World): Promise<void> {
  const cwd = e.w.roots.cur;
  for (let i = 1; i <= 22; i++) {
    const ts = (k: number): string => new Date(T2 + HOUR + i * 60_000 + k * 1000).toISOString();
    const use = (id: string, k: number) => ({
      type: 'assistant',
      cwd,
      timestamp: ts(k),
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x' } }],
      },
    });
    const failed = {
      type: 'user',
      cwd,
      timestamp: ts(2),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `m${i}`, is_error: true, content: 'boom' }],
      },
    };
    const first = claudeLine(cwd, { timestamp: ts(0) });
    const lines =
      i <= 4
        ? [first, use(`m${i}`, 1), failed, use(`n${i}`, 3)]
        : [first, claudeLine(cwd, { timestamp: ts(1) })];
    await putSession(
      { home: e.home, fx: e.w.s.f.fx },
      'claude',
      `p/${uuid(200 + i)}.jsonl`,
      jl(...lines),
    );
  }
}

export interface CandidateRow {
  id: string;
  content_sha256: string;
  lifecycle: string;
  deploy: Record<string, string>;
  target_paths: string[];
}
export function theRecord(e: Ed1World): CandidateRow {
  const files = lifecycleFiles(e) ?? [];
  if (files.length !== 1) throw new Error(`应恰有一条候选记录:${files.length}`);
  return recordOf(e, files[0] as string) as unknown as CandidateRow;
}
/** HEAD 里候选文件的正文段(从第一个段标记到结尾,去掉末尾空白) */
export function headBody(e: Ed1World): string {
  const t = gitIn(e, ['show', `HEAD:${theRecord(e).target_paths[0]}`]);
  return t.slice(t.indexOf('**做**')).trimEnd();
}

/** 三轮之后:候选在 shadow、22 个会话已进计数库;下一轮(T4)就会推进并授予 */
export async function shadowWorld(prefix: string, o: { phase?: number } = {}): Promise<Ed1World> {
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
  for (const at of [T1, T2, T3]) {
    if (at === T3) await observed(e);
    const r = await round(e.w, at, o);
    const faults = r.rounds.flatMap((x) => x.faults);
    if (r.rounds.length !== 1 || faults.length > 0) {
      throw new Error(`准备轮应恰跑一轮且无故障:${r.rounds.length} ${JSON.stringify(faults)}`);
    }
  }
  return e;
}
