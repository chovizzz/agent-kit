/**
 * 闸读口里**与候选无关**的全局输入(W0-41;D3f)。S3 的收集器(`existing` / `budget`)与 `rsi auto resume` 对 `gate_internal` 的重查探针
 * 消费**同一份** {@link GateGlobalInputs},所以「探针口径 = 闸口径」不会各写一份而漂移。
 *
 * - 所有成员都是**惰性异步函数**:构造不读盘、不跑 lint;只有收集器 / 探针调用时才发生 I/O(W0-40 第 19 条①「只在 S3 到达闸时复扫」)。
 * - 任何读不出 / 不合规 = 抛 `RsiFailClosedError('internal', 详情)`(详情只进 `cause`),不给默认值、不退回缺省预算。
 * - 重查探针在 `../gate-probe.ts`(只含探针与封闭码表,不带本文件的 lint / 预算栈);本对象结构满足它的 `GateProbeSource`。
 * - 不 import 驱动 / 写出口 / 锁实现:读口全经注入(DIP)。
 */
import * as path from 'node:path';
import { RsiProjectIndexSchema } from '../../../contracts/rsi.js';
import type { IndexRead } from '../../services/attribution.js';
import { hasErrors } from '../../../contracts/diagnostics.js';
import type { Redactor } from '../../../contracts/redact.js';
import { lintRepo } from '../../../atoms/lint.js';
import { parseAtom } from '../../../atoms/parse.js';
import { mergeAtoms } from '../../../merge/merge.js';
import {
  loadKitConfig,
  prepareBudgetInputsWith,
  strictLintOptions,
} from '../../../budget/prepare.js';
import type { DedupeTarget } from '../../../reflect/dedupe.js';
import type { PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import { RsiFailClosedError } from '../../types.js';
import { isLockish } from '../gate-probe.js';
import type { ResidentAuto, BudgetSources } from './budget-collector.js';
import type { KitAtomRow } from './existing-collector.js';
import type { RenderLevelInputs } from './render-levels.js';

export interface GateGlobalInputs {
  kitRows(): Promise<readonly KitAtomRow[]>;
  budgetProfile(): Promise<Awaited<ReturnType<BudgetSources['profile']>>>;
  renderInputs(): Promise<RenderLevelInputs & { readonly enabled: readonly string[] }>;
  indexProjectNames(): Promise<readonly string[]>;
  frameworkSkillIds(): Promise<readonly string[]>;
  stableCandidates(): Promise<readonly DedupeTarget[]>;
  residents(): Promise<readonly ResidentAuto[]>;
  /** 账可读(内容不用,只证明读得出) */
  ledger(): Promise<unknown>;
}

export interface GateGlobalDeps {
  readonly repoRoot: string;
  readonly redactor: Pick<Redactor, 'pass2'>;
  /** `resolveAutoConfig` 的结果里取档位;非 `ok` 由调用方抛 */
  readonly autoProfile: () => Awaited<ReturnType<BudgetSources['profile']>> | null;
  /** 项目索引(`bad` = 缺失 / 不合规 → 抛) */
  readonly readIndex: () => Promise<IndexRead>;
  readonly presetIds: () => Promise<readonly string[]>;
  /** 权威记录;读不出抛(私有仓库不存在由调用方决定给 `[]` 还是抛) */
  readonly records: () => Promise<readonly PersonalLifecycleRecord[]>;
  readonly ledger: () => Promise<unknown>;
  /** 私有仓库 HEAD 里该记录的原子文件全文;不在 = `null`,读不出抛 */
  readonly atomText: (rec: PersonalLifecycleRecord) => Promise<string | null>;
}

/** 一条已部署记录的配额占用内容。分类没有对应的配额口径 / 文件不在 / 读不出 / 解析不了 / 内容哈希与记录不符 = 抛 `internal`;失锁类错误原样上抛 */
export async function residentOf(
  rec: PersonalLifecycleRecord,
  atomText: GateGlobalDeps['atomText'],
): Promise<ResidentAuto> {
  const { category } = rec;
  if (category !== 'rule' && category !== 'pitfall') {
    throw new RsiFailClosedError('internal', 'resident category has no quota class');
  }
  let text: string | null;
  try {
    text = await atomText(rec);
  } catch (e) {
    if (isLockish(e)) throw e;
    throw new RsiFailClosedError('internal', 'resident atom unreadable');
  }
  if (text === null) throw new RsiFailClosedError('internal', 'resident atom missing');
  const atom = parseAtom(text, rec.target_paths[0] ?? '').atom;
  if (atom === undefined) throw new RsiFailClosedError('internal', 'resident atom unparsable');
  if (atom.sha256 !== rec.content_sha256) {
    throw new RsiFailClosedError('internal', 'resident atom hash mismatch');
  }
  const { do: doText, why, verify } = atom.body;
  return { category, title: atom.fm.title, do: doText, why, verify };
}

export function makeGateGlobalInputs(d: GateGlobalDeps): GateGlobalInputs {
  return {
    async kitRows() {
      const kitCfg = loadKitConfig(d.repoRoot);
      if (kitCfg.config === undefined) {
        throw new RsiFailClosedError('internal', 'kit rows: kit.toml unavailable');
      }
      const lint = await lintRepo(d.repoRoot, strictLintOptions(kitCfg.config, d.redactor));
      // `scanErrors > 0` 必伴随 error 级 ATOM_EVIDENCE_SCAN_ERROR 诊断(lint.ts 同处累加),故与 hasErrors 等价;保留作纵深(与 prepare.ts 的严格口径逐字一致)
      if (hasErrors(lint.diagnostics) || lint.scanErrors > 0) {
        throw new RsiFailClosedError('internal', 'kit rows lint error');
      }
      const merged = mergeAtoms(lint.atoms);
      if (hasErrors(merged.diagnostics)) throw new RsiFailClosedError('internal');
      return merged.atoms.map(({ atom }) => ({
        id: atom.fm.id,
        title: atom.fm.title,
        layer: atom.fm.layer,
        do: atom.body.do,
        why: atom.body.why,
        status: atom.fm.status,
        signature:
          atom.fm.signature === undefined
            ? undefined
            : { type: atom.fm.signature.type, pattern: atom.fm.signature.pattern },
        strength: atom.fm.strength,
        org: atom.sourcePath.startsWith('rules/org/'),
      }));
    },
    async budgetProfile() {
      const p = d.autoProfile();
      if (p === null) throw new RsiFailClosedError('internal');
      return p;
    },
    async renderInputs() {
      const p = await prepareBudgetInputsWith(d.repoRoot, () => undefined, undefined, {
        strictLint: true,
        redactor: d.redactor,
      });
      if (p.inputs === undefined) {
        const codes = p.diagnostics.map((x) => x.code).join(',');
        throw new RsiFailClosedError('internal', `budget inputs ${p.failure ?? 'merge'}: ${codes}`);
      }
      return {
        config: p.inputs.config,
        files: p.inputs.rendered.files,
        enabled: p.inputs.config.agents.enabled,
      };
    },
    async indexProjectNames() {
      const idx = await d.readIndex();
      if (idx.kind !== 'ok') throw new RsiFailClosedError('internal');
      const parsed = RsiProjectIndexSchema.parse(idx.index);
      return parsed.entries.flatMap((e) => e.roots.map((r) => path.basename(r.path)));
    },
    frameworkSkillIds: async () => [
      'agent-kit-rsi',
      'agent-kit-capability',
      ...(await d.presetIds()),
    ],
    // V1 没有 stable 候选(无法产生);出现 = 未支持的状态 → 抛(fail-closed,不给空集合)
    async stableCandidates() {
      if ((await d.records()).some((r) => r.lifecycle === 'stable')) {
        throw new RsiFailClosedError('internal');
      }
      return [];
    },
    // 常驻自动原子 = 任一 agent 的 deploy 不为 none 的记录(W0-40 第 9 条):内容取私有仓库 HEAD 里的原子文件,逐条核对后交给配额累加;任一条拿不准就抛,不漏算
    async residents() {
      const out: ResidentAuto[] = [];
      for (const r of await d.records()) {
        const { claude, pi, codex } = r.deploy;
        if (claude === 'none' && pi === 'none' && codex === 'none') continue;
        out.push(await residentOf(r, d.atomText));
      }
      return out;
    },
    ledger: () => d.ledger(),
  };
}
