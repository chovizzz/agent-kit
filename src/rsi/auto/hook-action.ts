/**
 * W10b M3(W0-53 第 4.5 条):钩子重装提示的生产取数与「自动循环是否有效」的只读现算。`rsi hooks` 的安装变体决定与 `rsi auto status` 共用 {@link readAutoLoopEffective}。
 * 全部只读:不拿锁、不起子进程;读失败 = 不有效 / 不提示(提示是信息行,装不装得上由 `rsi hooks` 自己判)。
 */
import * as path from 'node:path';
import {
  HOOK_EVIDENCE_WRITABLE,
  PRODUCTION_SHAPES,
  isShapeWritable,
  sourceOf,
  entriesOf,
  type HookShape,
  type HookVariant,
} from '../../contracts/rsi-hooks.js';
import { BUILT_PHASE, phaseAtLeast, type RsiAgentId } from '../../contracts/rsi.js';
import { HooksRead } from '../../io/hooks-read.js';
import { getRealHome } from '../../io/paths.js';
import { exists, readFileSafe } from '../../io/read-fs.js';
import { isAutoLoopEffective, resolveAutoConfig } from '../auto-config.js';
import { ADMISSION_AGENTS } from '../canary/admission-plan.js';
import { canaryInstalledIn } from '../canary/hook-facts.js';
import { readAdmissionDoc } from '../canary/permit-read.js';
import { buildRsiPolicy } from '../config.js';
import { RSI_FILE_OWNER, rsiDirReadonly } from '../lock-read.js';
import { openRsiIo, piDirIsSet } from '../services/open.js';
import { loadRepoIdentity, parseRsiStateDoc, rsiStateOf } from '../state.js';
import type { RsiEarlyContext } from '../types.js';
import type { HookAction } from './read/ports.js';

const STATE_MAX_BYTES = 64 * 1024 * 1024;

const hasCanary = (s: HookShape): boolean =>
  (s.kind === 'file' ? sourceOf(s, 'canary') : entriesOf(s, 'canary')) !== null;

/** 自动循环有效(状态 `confirmed` ∧ `[rsi.auto]` 开启 ∧ 相位)时返回 `.state/rsi`;其余与任何读失败 = `null` */
async function loopDir(ctx: RsiEarlyContext, phase: number): Promise<string | null> {
  try {
    const open = await openRsiIo(ctx);
    if (open.kind !== 'ready') return null;
    const { io, config } = open.ctx;
    const d = await rsiDirReadonly(io);
    if (d.kind !== 'ok') return null;
    const stopPresent = await exists(path.join(d.dir, 'STOP'));
    const r = await readFileSafe(path.join(d.dir, 'state.json'), {
      maxBytes: STATE_MAX_BYTES,
      owner: RSI_FILE_OWNER,
    });
    if (r.kind !== 'ok') return null;
    const doc = parseRsiStateDoc(r.bytes);
    const identity = await loadRepoIdentity(config, await buildRsiPolicy(config));
    const confirmed = rsiStateOf({ config, stopPresent, doc, identity }).state === 'confirmed';
    return isAutoLoopEffective(confirmed, resolveAutoConfig(config), phase) ? d.dir : null;
  } catch {
    return null;
  }
}

/**
 * `rsi hooks` 的生产 `variantOf`:自动循环有效、相位 ≥ V1b、形状有 canary 变体、形状可写,四者同时成立 → `canary`,否则 `plain`。
 * 一次命令内只算一次(计划在拿锁前后各算一遍,变体中途变化会让计划作废)。
 */
export function makeVariantOf(
  ctx: RsiEarlyContext,
  agentVersion: (agent: RsiAgentId) => string | undefined,
  phase: number = BUILT_PHASE,
): (agent: RsiAgentId) => Promise<HookVariant> {
  const decide = async (agent: RsiAgentId): Promise<HookVariant> => {
    const shape = PRODUCTION_SHAPES[agent];
    if (!phaseAtLeast('V1b', phase) || !hasCanary(shape)) return 'plain';
    if ((await loopDir(ctx, phase)) === null) return 'plain';
    return isShapeWritable(shape, agentVersion(agent)) ? 'canary' : 'plain';
  };
  const memo = new Map<RsiAgentId, Promise<HookVariant>>();
  return (agent) => {
    const got = memo.get(agent) ?? decide(agent);
    memo.set(agent, got);
    return got;
  };
}

/**
 * `rsi auto status` 的重装提示:自动循环有效且相位 ≥ V1b 时,对「装着 kit 扩展、形状有可写的 canary 变体」的 agent 给出原因。
 *  - 目标存在但不是当前 canary 源码 → `not_canary`;
 *  - 准入条目是 `failed` → `admission_failed`(重装一次即显式重开,第 4.4 条)。
 * 目标不存在 = 用户没装,不提示;目录被环境变量改走时 `rsi hooks` 不支持,也不提示。
 */
export async function readHookActions(
  ctx: RsiEarlyContext,
  phase: number,
): Promise<readonly HookAction[]> {
  if (!phaseAtLeast('V1b', phase)) return [];
  const dir = await loopDir(ctx, phase);
  if (dir === null) return [];
  const out: HookAction[] = [];
  for (const agent of ADMISSION_AGENTS) {
    const shape = PRODUCTION_SHAPES[agent];
    if (!hasCanary(shape) || !HOOK_EVIDENCE_WRITABLE.includes(shape.evidence)) continue;
    if (agent === 'pi' && piDirIsSet(ctx.env)) continue;
    try {
      const target = await new HooksRead({ home: getRealHome(ctx.env) }).readTarget(agent);
      if (target === null) continue;
      if (!canaryInstalledIn(shape, target.bytes)) {
        out.push({ agent, reason: 'not_canary' });
        continue;
      }
      const doc = await readAdmissionDoc(dir);
      if (doc.kind === 'ok' && doc.value.agents[agent]?.state === 'failed') {
        out.push({ agent, reason: 'admission_failed' });
      }
    } catch {
      continue;
    }
  }
  return out;
}
