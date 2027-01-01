/**
 * `canary.json` 的写入方(docs/contracts.md R21-6.10、R21-9.5「对账先于授予」、R21-10.1、M13-4)。**worker 持 `rsi/lock` 与 `personal/lock` 写,0600**,
 * 经 `writeRsiFileAtomic`(临时文件 + rename)。三个入口:
 *  - {@link grantCanary}:授予影响(写一份「注入这个候选」的缓存)。**两把锁都要持**;在锁内依次:① 重读撤销凭据(读不到 → 拒绝;候选被列出 → 拒绝),并跑**统一对账屏障**
 *    {@link reconcileBarrier}(R21-9.5:**全部**凭据都已对账——canary.json 无残留条目、分组账已有对应 stop 行、权威记录已终态——否则不做任何授予;不只是「当前候选未被撤销」);
 *    ② 重读权威记录并核对该候选确在 `canary`、`content_sha256` 一致、且**没有别的候选占用评估名额**(M13-4,名额检查在锁内、按权威记录现算);
 *    ③ 跨字段语义校验({@link canaryDocProblem},与 hint 读侧同一份)并拒绝空的 `agents_inject`;④ `generation` = 现有文件的代数 + 1(现有文件读不到 / 不合规 → 从 1 起:覆盖它是安全方向),
 *    `revocation_gen` = 写入时撤销凭据的行数,`overlaps_preset` = 权威记录里该候选 G4 的结果(W0-18);⑤ 写。任何一步不成立 → 不写,返回拒绝码。
 *  - {@link muteCanary}:`AUTO_PAUSE` / 熔断(R21-10.1)——置为不注入(`agents_inject = []`、`p_by_agent = {}`),`generation + 1`。只减少影响,只需 `rsi/lock`。
 *  - {@link removeCanary}:撤销路径清理(R21-9.5):删文件。只需 `rsi/lock`。**生产里该调用必须发生在撤销凭据落盘之后**(凭据单独即可让 hint 停,清理只是收口)。
 */
import {
  CanaryDocSchema,
  type CanaryDoc,
  type PersonalLifecycleRecord,
  type RsiRevocationLine,
} from '../../contracts/rsi-personal.js';
import { RsiLockError } from '../lock-error.js';
import { canonicalJson } from '../../io/canonical-json.js';
import type { IoContext } from '../../io/paths.js';
import type { AuthoritativeStore, RevocationReader } from '../personal/candidate-ports.js';
import { evaluationSlotOccupied } from '../personal/transition-table.js';
import { isTerminalLifecycle } from '../personal/transition-table.js';
import { readLedger } from './ledger.js';
import { revocationRefOf } from './files.js';
import { PreRenameDenied, writeRsiFileAtomic, type HeldLock } from './atomic-write.js';
import {
  grantScope,
  isRecheckReceipt,
  recheckWired,
  type GrowthRecheckPort,
} from './growth-recheck.js';
import { canaryDocProblem } from './canary-doc.js';
import { CANARY_FILES, sha12Of } from './files.js';
import { readCanaryDoc } from './permit-read.js';
import { hasSinkPass } from './growth-sinks.js';
import type { GrowthPass } from '../personal/stage/growth.js';

export interface GrantInput {
  candidate_id: string;
  content_sha256: string;
  p_by_agent: CanaryDoc['p_by_agent'];
  agents_inject: CanaryDoc['agents_inject'];
  background_fp: string;
  background_fp_ex: string;
  policy_fp: string;
}

export interface CanaryWriterDeps {
  io: IoContext;
  rsiDir: string;
  locks: { rsi: HeldLock; personal: HeldLock };
  revocations: RevocationReader;
  store: Pick<AuthoritativeStore, 'readAll'>;
  /**
   * 注入正文的**权威来源**(装配处从私有仓库里该候选的原子文件渲染;调用方不能自带正文——否则「声明的哈希」与「实际输出的正文」没有绑定)。
   * 在两把锁内、核对完权威记录之后调用;返回 `null` 或抛错 = 拿不到 → 拒绝授予。
   */
  bodyOf(rec: PersonalLifecycleRecord): Promise<string | null>;
  /**
   * 提交前复核端口(D2 S1-b;W0-43 第 6 条;必填):tmp 写完之后、rename 之前由本函数**强制**传给 `writeRsiFileAtomic`。每回合在装配处现建(绑定本回合的 round 与读口)。
   * 缺 / 畸形 → 在任何读写之前 `refused{growth_denied:recheck_unwired}`。
   */
  recheck: GrowthRecheckPort;
}

export type GrantRefusal =
  | 'revocations_invalid'
  | 'revoked'
  | 'reconcile_incomplete'
  | 'repo_unreadable'
  | 'candidate_not_canary'
  | 'content_changed'
  | 'slot_occupied'
  | 'body_unavailable'
  /** 缺 / 伪 `GrowthPass`(D1b-2:函数第一条语句,先于锁断言与任何读写) */
  | 'growth_denied'
  /** 提交前复核拒绝(D2 S1-b):`growth_denied:<码>`(码见 `growth-recheck.ts`;`stale:<原因>` 为 `StaleGrowth`);与既有 refused 分支同形 */
  | `growth_denied:${string}`
  | `doc_invalid:${string}`;

export type GrantResult =
  { kind: 'written'; doc: CanaryDoc } | { kind: 'refused'; reason: GrantRefusal };

const listed = (lines: readonly RsiRevocationLine[], id: string, sha: string): boolean =>
  lines.some((l) => l.candidate_id === id && l.content_sha256 === sha);

/** 对账屏障的结果:每条未对账的凭据一个原因 */
export type BarrierResult = { ok: true } | { ok: false; pending: string[] };

/**
 * R21-9.5 统一对账屏障(只读检查;调用方须已持两把锁):对**每条**凭据核对 ① canary.json 不再列出该 (id, sha);② 分组账已有 `revocation_ref` 相同的 stop 行;
 * ③ 权威记录里与之匹配(id + sha)的候选已是终态(无记录 = 无事可做)。任一不成立 → 未对账 → 不得授予。账读不了 / 不合规也算未对账。
 */
export async function reconcileBarrier(
  d: Pick<CanaryWriterDeps, 'rsiDir'>,
  lines: readonly RsiRevocationLine[],
  records: readonly PersonalLifecycleRecord[],
): Promise<BarrierResult> {
  const pending: string[] = [];
  const ledger = await readLedger(d.rsiDir);
  const stops = new Set<string>();
  if (ledger.kind === 'ok') {
    for (const l of ledger.lines)
      if (l.kind === 'stop' && l.revocation_ref !== null) stops.add(l.revocation_ref);
  }
  const cache = await readCanaryDoc(d.rsiDir);
  // 账不合规是整体问题(与有无凭据无关):空凭据集也不得绕过
  if (ledger.kind === 'invalid') pending.push('ledger_invalid');
  for (const l of lines) {
    const ref = revocationRefOf(l);
    if (cache.kind === 'unreadable') pending.push(`${ref}:cache_unreadable`);
    else if (
      cache.kind === 'ok' &&
      cache.value.candidate_id === l.candidate_id &&
      cache.value.content_sha256 === l.content_sha256
    ) {
      pending.push(`${ref}:cache_residual`);
    }
    // 账不存在 ≠ 已对账:要证明 stop 行存在,账不存在(stops 为空)同样算缺(主代理验收复评 H4-R)
    if (!stops.has(ref)) pending.push(`${ref}:stop_missing`);
    const rec = records.find(
      (r) => r.id === l.candidate_id && r.content_sha256 === l.content_sha256,
    );
    if (rec !== undefined && !isTerminalLifecycle(rec.lifecycle))
      pending.push(`${ref}:record_not_terminal`);
  }
  return pending.length === 0 ? { ok: true } : { ok: false, pending };
}

export { reconcileCaches } from './canary-reconcile.js';

/**
 * 授予影响。**增影响汇点**(`GROWTH_SINKS`):`pass` 必填、非可选;第一条语句检查其存在与品牌(D1b-2 只验这一层,真实性 / op 绑定 / 一次性归 D2 的 `requireGrowth`),缺 / 伪 → `growth_denied`,零写入。D2 S1-b:rename 之前另有强制的提交前复核(`deps.recheck`,见 `growth-recheck.ts`),拒绝 → `growth_denied:<码>`,tmp 已删、目标文件不动。
 */
export async function grantCanary(
  d: CanaryWriterDeps,
  g0: GrantInput,
  pass: GrowthPass,
): Promise<GrantResult> {
  if (!hasSinkPass(pass)) return { kind: 'refused', reason: 'growth_denied' };
  await d.locks.rsi.assertHeld();
  await d.locks.personal.assertHeld();
  // 复核端口漏接 = 拒绝(先于任何数据读写 / 写 tmp;不读它的返回值,只核形状)
  if (!recheckWired(d.recheck, 'grant')) {
    return { kind: 'refused', reason: 'growth_denied:recheck_unwired' };
  }
  // 入口把调用方输入快照一次(展开只读每个自有属性一次):带 getter 的输入不能在前置读 / 文档 / 复核之间给出不同的候选
  const g: GrantInput = { ...g0 };
  // ① 对账先于授予:持锁重读撤销凭据
  const rv = await d.revocations.read();
  if (rv.kind !== 'ok') return { kind: 'refused', reason: 'revocations_invalid' };
  if (listed(rv.lines, g.candidate_id, g.content_sha256)) {
    return { kind: 'refused', reason: 'revoked' };
  }
  // ② 权威记录:先过统一对账屏障(全部凭据),再核候选确在 canary、内容未变、名额没有被别的候选占用(M13-4)
  const all = await d.store.readAll();
  if (all.kind !== 'ok') return { kind: 'refused', reason: 'repo_unreadable' };
  const barrier = await reconcileBarrier(d, rv.lines, all.value);
  if (!barrier.ok) return { kind: 'refused', reason: 'reconcile_incomplete' };
  const rec: PersonalLifecycleRecord | undefined = all.value.find((r) => r.id === g.candidate_id);
  if (rec === undefined || rec.lifecycle !== 'canary') {
    return { kind: 'refused', reason: 'candidate_not_canary' };
  }
  if (rec.content_sha256 !== g.content_sha256)
    return { kind: 'refused', reason: 'content_changed' };
  if (evaluationSlotOccupied(all.value.filter((r) => r.id !== g.candidate_id))) {
    return { kind: 'refused', reason: 'slot_occupied' };
  }
  // 正文只取权威来源
  let body: string | null = null;
  try {
    body = await d.bodyOf(rec);
  } catch (e) {
    if (e instanceof RsiLockError) throw e;
  }
  if (body === null) return { kind: 'refused', reason: 'body_unavailable' };
  // ③ ④ 文档
  const prev = await readCanaryDoc(d.rsiDir);
  const generation = (prev.kind === 'ok' ? prev.value.generation : 0) + 1;
  const parsed = CanaryDocSchema.safeParse({
    candidate_id: g.candidate_id,
    content_sha256: g.content_sha256,
    body,
    content_sha12: sha12Of(g.content_sha256),
    p_by_agent: g.p_by_agent,
    agents_inject: [...g.agents_inject].sort(),
    background_fp: g.background_fp,
    background_fp_ex: g.background_fp_ex,
    policy_fp: g.policy_fp,
    revocation_gen: rv.lines.length,
    generation,
    // W0-18:取该候选权威记录里 G4 的结果(调用方不能自带)
    overlaps_preset: rec.overlaps_preset,
  });
  if (!parsed.success) return { kind: 'refused', reason: 'doc_invalid:schema' };
  const problem = canaryDocProblem(parsed.data);
  if (problem !== null) return { kind: 'refused', reason: `doc_invalid:${problem}` };
  // 空的 `agents_inject` 只能由静音写出:授予写出空的,下一轮会被当成待授予,每轮重写一次(`canaryDocProblem` 与 hint 读侧共用,静音后的文件在那里是合法的,所以在这里拒)
  if (parsed.data.agents_inject.length === 0) {
    return { kind: 'refused', reason: 'doc_invalid:agents_empty' };
  }
  // ⑤ 写(写点前复核两把锁;rename 之前**强制**经复核端口:现读记录 / 凭据 / purge / 判官 / 外部否决 + 消耗 pass)
  // 复核的候选身份取自**已校验、即将落盘的文档**(不再读调用方的 `g`:带 getter 的输入不能让写下的候选与被复核消耗的 pass 分叉)
  // 身份快照与预期回执作用域**在调用端口之前**固定:端口拿到的是冻结副本,改写它既无效也不影响验收用的作用域
  const scope = grantScope({
    id: parsed.data.candidate_id,
    content_sha256: parsed.data.content_sha256,
  });
  const cand = Object.freeze({
    id: parsed.data.candidate_id,
    content_sha256: parsed.data.content_sha256,
  });
  try {
    await writeRsiFileAtomic(
      d.io,
      d.rsiDir,
      CANARY_FILES.canary,
      canonicalJson(parsed.data),
      [d.locks.rsi, d.locks.personal],
      async (ticket) => {
        const receipt = await d.recheck.grant(pass, cand, ticket);
        // 回执只有真复核函数在 `requireGrowth` 成功后才签发,且绑定 pass 与本次提交的票据:空实现 / 提前返回 / 别的 pass 或更早签发的回执 = 不 rename
        if (!isRecheckReceipt(receipt, pass, ticket, scope))
          throw new PreRenameDenied('recheck_unverified');
      },
    );
  } catch (e) {
    if (e instanceof PreRenameDenied) return { kind: 'refused', reason: `growth_denied:${e.code}` };
    throw e;
  }
  return { kind: 'written', doc: parsed.data };
}

// `muteCanary` / `removeCanary` 已拆到 `canary-mute.ts`(装配块 C1b:worker 骨架的闭包不得含授予入口 `grantCanary`;本文件原样再导出,既有 import 路径不变)
export { muteCanary, removeCanary } from './canary-mute.js';
