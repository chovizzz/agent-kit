/**
 * JV-1(W0-37):把「会话指针 + 读宿主文件的结果」折成要写进提案的 `host_session` / `host_recorded`。ingest(新提案)与 `judge --record-host`(回填)共用,
 * 保证两条路径的判据逐字相同。纯编排:读文件经注入的 {@link HostModelReader},本函数不碰文件系统,不抛(任何失败 = 只留指针、不留厂商记录)。
 */
import { hostRecordedBindingFor } from '../contracts/judge-binding.js';
import type { Redactor } from '../contracts/redact.js';
import type { HostRecorded, HostSession, Proposal } from '../contracts/proposal.js';
import { vendorOfHostModels } from '../contracts/vendor.js';
import type { HostAnchor, HostModelReader, HostReadFailure, HostWindow } from './types.js';

export type HostRecordWhy =
  | HostReadFailure
  | 'empty'
  | 'too_many'
  | 'bad_model'
  | 'unknown_vendor'
  | 'mixed_vendor'
  | 'rescan_hit';

export interface HostRecordPlan {
  readonly session: HostSession;
  /** 读到且推得出厂商时的结果;否则 undefined,`why` 给原因(只留指针) */
  readonly vendor?: string;
  readonly models?: readonly string[];
  readonly why?: HostRecordWhy;
  /** 按已解析的提案(要用它的 id 算 binding)构造 `host_recorded`;`why` 非空时不存在 */
  readonly recorded?: (base: Proposal) => HostRecorded;
}

export async function planHostRecord(args: {
  sessionId: string;
  window: HostWindow;
  /** 会话绑定锚点(必填):读不到宿主写的、含它的工具结果行 → `anchor_not_found`,只留指针 */
  anchor: HostAnchor;
  read: HostModelReader;
  now: Date;
  kitVersion: string;
  redactor?: Pick<Redactor, 'pass2'> | undefined;
}): Promise<HostRecordPlan> {
  const session: HostSession = {
    host: 'claude_code',
    session_id: args.sessionId,
    window_from: new Date(args.window.fromMs).toISOString(),
    window_to: new Date(args.window.toMs).toISOString(),
  };
  let res;
  try {
    res = await args.read(args.sessionId, args.window, args.anchor);
  } catch {
    return { session, why: 'io_error' };
  }
  if (!res.ok) return { session, why: res.why };
  const v = vendorOfHostModels(res.models);
  if (!v.ok) return { session, why: v.why };
  const models = [...res.models].sort();
  const body = {
    vendor: v.vendor,
    models,
    session_id: args.sessionId,
    method: 'host_session_file' as const,
    recorded_at: args.now.toISOString(),
    kit_version: args.kitVersion,
  };
  // 模型串是外部写入的自由文本:先过脱敏复扫,脏就不留厂商记录(不让它把整个 ingest 拖进 rescan_hit)
  if (args.redactor !== undefined) {
    let clean = false;
    try {
      clean = args.redactor.pass2(JSON.stringify([models, session])).clean;
    } catch {
      clean = false;
    }
    if (!clean) return { session, why: 'rescan_hit' };
  }
  return {
    session,
    vendor: v.vendor,
    models,
    recorded: (base) => ({ ...body, binding_sha256: hostRecordedBindingFor(base, body) }),
  };
}
