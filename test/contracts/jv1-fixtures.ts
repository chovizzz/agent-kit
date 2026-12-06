/**
 * JV-1(W0-37)宿主记录的内存提案构造器。全部合成数据:会话 id / 模型串都是夹具自造,不取自任何真实会话。
 * binding 用生产同一函数算出(`judge-binding.ts`),所以「有效记录」的夹具就是真有效;`raw: true` 绕过 ProposalSchema 构造「手改 / 不自洽」的记录。
 */
import { hostRecordedBindingFor } from '../../src/contracts/judge-binding.js';
import { ProposalSchema, type Proposal } from '../../src/contracts/proposal.js';

/** 合成的 32 位十六进制会话 id */
export const HOST_SID = '3f2a9c1e5b7d4e8a9c0b1d2e3f405162';
export const HOST_SID_OTHER = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';

export interface HostFixtureOpts {
  readonly models?: readonly string[];
  readonly vendor?: string;
  /** `host_recorded.session_id`(缺省 = HOST_SID) */
  readonly recordedSession?: string;
  /** `host_session.session_id`(缺省 = HOST_SID);`null` = 不写 host_session */
  readonly pointerSession?: string | null;
  readonly tamper?: (binding: string) => string;
  /** 不过 ProposalSchema(构造被手改 / 不自洽的记录) */
  readonly raw?: boolean;
}

export function withHostRecorded(p: Proposal, o: HostFixtureOpts = {}): Proposal {
  const pointer = o.pointerSession === undefined ? HOST_SID : o.pointerSession;
  const session =
    pointer === null
      ? {}
      : {
          host_session: {
            host: 'claude_code' as const,
            session_id: pointer,
            window_from: '2026-10-14T05:30:00Z',
            window_to: '2026-10-14T05:40:00Z',
          },
        };
  const withSession = { ...p, reflector: { ...p.reflector, ...session } };
  const body = {
    vendor: o.vendor ?? 'anthropic',
    models: [...(o.models ?? ['claude-opus-x'])],
    session_id: o.recordedSession ?? HOST_SID,
    method: 'host_session_file' as const,
    recorded_at: '2026-10-14T05:41:00Z',
    kit_version: '0.2.0',
  };
  const binding = (o.tamper ?? ((b: string) => b))(
    hostRecordedBindingFor(withSession as Proposal, body),
  );
  const doc = {
    ...withSession,
    reflector: { ...withSession.reflector, host_recorded: { ...body, binding_sha256: binding } },
  };
  return o.raw === true ? (doc as unknown as Proposal) : ProposalSchema.parse(doc);
}
