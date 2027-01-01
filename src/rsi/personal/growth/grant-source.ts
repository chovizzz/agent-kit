/**
 * W10b M4(W0-53 第 5 条):候选授予的三个**只读**来源——G11 的准入事实、`GrantInput`、注入正文。真实读口由 `assemble-growth.ts` 注入。
 *  - 任一来源缺失 / 读失败 / 形状不对 = 拒(`null` 或全假),从不换默认值;失锁类错误原样上抛,由调用方处置。
 *  - {@link admittedOf} 是「哪些 agent 可以注入」的唯一判定:G11({@link admissionFactOf})与授予输入({@link makeGrantPlan})共用,两处不会各算各的。
 *  - `AdmissionFact` 不带 agent,所以「版本相符」要求文件里**每个** admitted 的 agent 都相符:只要有一个不符,本轮不授予也不注入。
 * 本文件不 import `canary-writer.ts`(闭包门只许装配根引它):{@link GrantPlan} 是结构类型,由装配根绑定为 `GrantInput`。
 */
import { splitFrontmatter } from '../../../atoms/frontmatter.js';
import { parseAtom, parseBody } from '../../../atoms/parse.js';
import type {
  CanaryAdmission,
  CanaryDoc,
  PersonalLifecycleRecord,
} from '../../../contracts/rsi-personal.js';
import { RSI_CANARY_P } from '../../../contracts/rsi.js';
import type { Read3 } from '../../canary/permit-port.js';
import type { AdmissionFact } from '../stage/growth.js';

type GrantAgent = CanaryDoc['agents_inject'][number];
/** 按字节序,与 `canary.json` 要求的顺序一致 */
const GRANT_AGENTS: readonly GrantAgent[] = Object.freeze(['claude', 'pi']);

export interface AdmittedSources {
  /** 准入文件现读;读不出 = `unreadable` 或抛错 */
  doc(): Promise<Read3<CanaryAdmission>>;
  /** 当前钩子形状版本 */
  shapeVersion(agent: GrantAgent): string;
  /** 本轮的 agent 版本;取不到 = `null` */
  agentVersion(agent: GrantAgent): Promise<string | null>;
}

export interface Admitted {
  /** 准入文件读得出且合规 */
  readonly readable: boolean;
  /** 状态为 admitted 的 agent */
  readonly agents: readonly GrantAgent[];
  /** `agents` 里每一个的形状版本与 agent 版本都和现在相符 */
  readonly allMatch: boolean;
}

export async function admittedOf(s: AdmittedSources): Promise<Admitted> {
  const d = await s.doc();
  if (d.kind !== 'ok') return { readable: false, agents: [], allMatch: false };
  const agents: GrantAgent[] = [];
  let allMatch = true;
  for (const a of GRANT_AGENTS) {
    const e = d.value.agents[a];
    if (e?.state !== 'admitted') continue;
    agents.push(a);
    // 形状已不符就不再取版本(与 hint 的判定同序)
    const now = e.shape_version === s.shapeVersion(a) ? await s.agentVersion(a) : null;
    if (now === null || now !== e.agent_version) allMatch = false;
  }
  return { readable: true, agents, allMatch };
}

/** G11 读口的生产映射:`wired` = 准入文件读得出;`effective` = 至少一个 agent 已准入;`versionsMatch` = 已准入的全部相符 */
export async function admissionFactOf(s: AdmittedSources): Promise<AdmissionFact> {
  const a = await admittedOf(s);
  const effective = a.agents.length > 0;
  return { wired: a.readable, effective, versionsMatch: effective && a.allMatch };
}

/** 与 `GrantInput` 同形 */
export interface GrantPlan {
  candidate_id: string;
  content_sha256: string;
  p_by_agent: CanaryDoc['p_by_agent'];
  agents_inject: CanaryDoc['agents_inject'];
  background_fp: string;
  background_fp_ex: string;
  policy_fp: string;
}

/** 托管登记表(SyncLedger)的读取结果;`absent` = 从没同步过 */
export type PayloadRead =
  | { readonly kind: 'ok'; readonly sha256: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' };

export interface GrantPlanSources {
  readonly admitted: AdmittedSources;
  payload(): Promise<PayloadRead>;
  /** 排除策略指纹,与 hint 现算的同一个函数 */
  policyFp(): Promise<string>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const isSha = (x: unknown): x is string => typeof x === 'string' && SHA256_RE.test(x);

export function makeGrantPlan(
  s: GrantPlanSources,
): (rec: PersonalLifecycleRecord) => Promise<GrantPlan | null> {
  return async (rec) => {
    if (typeof rec.id !== 'string' || rec.id === '' || !isSha(rec.content_sha256)) return null;
    const a = await admittedOf(s.admitted);
    if (!a.readable || a.agents.length === 0 || !a.allMatch) return null;
    const payload = await s.payload();
    // 没有登记表时 W0-7 给出全零指纹,但授予不用它:第 5 条要求来源缺失 = 拒
    if (payload.kind !== 'ok' || !isSha(payload.sha256)) return null;
    const policyFp = await s.policyFp();
    if (!isSha(policyFp)) return null;
    const background = payload.sha256.slice(0, 16);
    return {
      candidate_id: rec.id,
      content_sha256: rec.content_sha256,
      p_by_agent: Object.fromEntries(a.agents.map((x) => [x, RSI_CANARY_P])),
      agents_inject: [...a.agents],
      background_fp: background,
      // R21-6.4 的「去掉当前候选托管块」:V1 的候选不写托管块,去掉与不去掉是同一份内容
      background_fp_ex: background,
      policy_fp: policyFp,
    };
  };
}

/**
 * 注入正文 = 私有仓库 HEAD 里该候选原子文件的正文段原文(从第一个段标记到结尾),与 G5 计算注入字节数时量的是同一段。
 * 文件不在、解析不了、内容哈希与记录不符 = `null`;读失败由 `read` 抛出。
 */
export function makeBodySource(
  read: (rec: PersonalLifecycleRecord) => Promise<string | null>,
): (rec: PersonalLifecycleRecord) => Promise<string | null> {
  return async (rec) => {
    const relPath = rec.target_paths[0];
    if (relPath === undefined) return null;
    const text = await read(rec);
    if (text === null) return null;
    const atom = parseAtom(text, relPath).atom;
    if (atom === undefined || atom.sha256 !== rec.content_sha256) return null;
    const { bodyText } = parseBody(splitFrontmatter(text).body, relPath);
    return Buffer.byteLength(bodyText, 'utf8') === atom.bodyBytes ? bodyText : null;
  };
}
