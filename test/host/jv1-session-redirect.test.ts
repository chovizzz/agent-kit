/**
 * JV-1(W0-37 第 3 条、第 7 条②)会话绑定:`CLAUDE_CODE_SESSION_ID` 只是「去哪找」的线索,由调用方环境给出;
 * 被读会话在窗口内还必须有**宿主写的工具结果行**(`user` 行的 `tool_result`)含本次提案的 digest id,否则 → none。
 * 本文件用真实的读取器(临时目录里的合成会话文件)+ 真实的 `planHostRecord` + 真实的 `vendorEvidence`,把「指针被指向别的会话」能走多远钉成用例:
 *  - 指针被指向没见过这个 digest 的会话(哪怕它窗口内全是别家模型、有 assistant 行)→ none,同厂商裁判不会被算成跨厂商(收紧前这是已登记的残余);
 *  - assistant 自己在文本里写 digest id 不算;窗口内没有宿主写的、含 digest id 的行 → none;
 *  - 残余(钉住,不是期望行为):指向的会话**也**显示过这个 digest id(并发会话共用 / 嵌套会话 echo / 同 UID 改文件)时,仍按那个会话的模型记录;
 *  - 正向对照:指针 = 真会话,同厂商裁判不放行。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProposalSchema, type Proposal } from '../../src/contracts/proposal.js';
import { vendorEvidence } from '../../src/contracts/vendor.js';
import { readClaudeSessionModels } from '../../src/host/claude-session.js';
import { planHostRecord } from '../../src/host/record.js';
import { dashedSessionId, type HostWindow } from '../../src/host/types.js';
import { mkdirp, writeFile } from '../../src/io/safe-fs.js';
import { sessionDeclared, withSpawnedJudge } from '../contracts/n4-fixtures.js';
import { HOST_SID, HOST_SID_OTHER } from '../contracts/jv1-fixtures.js';
import { makeTempDir } from '../helpers/tmp.js';

const T0 = Math.min(Date.parse('2026-12-01T10:00:00Z'), Date.now() - 3_600_000);
const WIN: HostWindow = { fromMs: T0, toMs: T0 + 10 * 60_000 };
const NOW = new Date(T0 + 11 * 60_000);
const DIGEST = 'd_0123456789abcdef';

const row = (sid: string, model: string, at = T0 + 60_000, rowSid = dashedSessionId(sid)): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: rowSid,
    timestamp: new Date(at).toISOString(),
    message: { content: [{ type: 'text', text: 'ok' }], model },
  });

/** 宿主写的工具结果行(`rsi digest` 的输出);`sid` = 行自己声明的会话 */
const digestOutput = (sid: string, id = DIGEST, at = T0 + 20_000): string =>
  JSON.stringify({
    type: 'user',
    sessionId: dashedSessionId(sid),
    timestamp: new Date(at).toISOString(),
    message: {
      content: [
        { type: 'tool_result', content: `{\n  "digest_id": "${id}",\n  "agent": "claude"\n}` },
      ],
    },
  });

async function world(sessions: Record<string, string[]>) {
  const { ctx, dir } = await makeTempDir('jv1-redirect-');
  for (const [sid, lines] of Object.entries(sessions)) {
    const p = path.join(dir, '.claude', 'projects', '-proj-a', `${dashedSessionId(sid)}.jsonl`);
    await mkdirp(ctx, path.dirname(p));
    await writeFile(ctx, p, `${lines.join('\n')}\n`, { mode: 0o600 });
  }
  return dir;
}

/** 与 ingest 同一条路径:指针(会话 id)→ 真实读取器 → planHostRecord → 写进提案(同 `mergeProposals` 的两步) */
async function ingestAs(home: string, pointer: string): Promise<Proposal> {
  const plan = await planHostRecord({
    sessionId: pointer,
    window: WIN,
    anchor: { kind: 'digest_id', id: DIGEST, window: WIN },
    read: (sessionId, window, anchor) =>
      readClaudeSessionModels({ home, sessionId, window, anchor }),
    now: NOW,
    kitVersion: '0.2.0',
  });
  const base = sessionDeclared('claude');
  const withPointer = ProposalSchema.parse({
    ...base,
    reflector: { ...base.reflector, host_session: plan.session },
  });
  if (plan.recorded === undefined) return withPointer;
  return ProposalSchema.parse({
    ...withPointer,
    reflector: { ...withPointer.reflector, host_recorded: plan.recorded(withPointer) },
  });
}

const anthropicJudge = (p: Proposal): Proposal =>
  withSpawnedJudge(p, { vendor: 'anthropic', model: 'claude-example' });
const openaiJudge = (p: Proposal): Proposal =>
  withSpawnedJudge(p, { vendor: 'openai', model: 'gpt-example' });

describe('JV-1 会话指针被指向别的会话:实证', () => {
  it('正向对照:指针 = 产出会话(宿主写过含 digest id 的工具结果,anthropic 模型):anthropic 裁判不放行(同厂商),openai 裁判放行', async () => {
    const home = await world({
      [HOST_SID]: [row(HOST_SID, 'claude-opus-x'), digestOutput(HOST_SID)],
    });
    const p = await ingestAs(home, HOST_SID);
    expect(vendorEvidence(p).reflector).toMatchObject({
      tier: 'host_recorded',
      vendor: 'anthropic',
    });
    // 同厂商裁判在 schema 层就被拒(effectiveReflectorVendor = host_recorded.vendor),构造不出提案
    expect(() => anthropicJudge(p)).toThrow(/裁判厂商不得等于反思器厂商/);
    expect(vendorEvidence(openaiJudge(p)).ok).toBe(true);
  });

  it('指针被指向窗口内全是 openai 模型的并发会话(它没见过这个 digest id)→ none:anthropic 裁判不会被算成跨厂商', async () => {
    const home = await world({
      [HOST_SID]: [row(HOST_SID, 'claude-opus-x'), digestOutput(HOST_SID)],
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example'),
        digestOutput(HOST_SID_OTHER, 'd_fedcba9876543210'), // 它自己的另一个 digest,不是本提案的
      ],
    });
    const redirected = await ingestAs(home, HOST_SID_OTHER);
    expect(redirected.reflector.host_session?.session_id).toBe(HOST_SID_OTHER); // 只留指针
    expect(redirected.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(redirected).reflector.tier).toBe('none');
    expect(vendorEvidence(anthropicJudge(redirected)).ok).toBe(false);
    expect(vendorEvidence(openaiJudge(redirected)).ok).toBe(false);
    // 同一个世界里指针没被改指向:同一个裁判同样不放行(同厂商),openai 裁判放行
    const honest = await ingestAs(home, HOST_SID);
    expect(() => anthropicJudge(honest)).toThrow(/裁判厂商不得等于反思器厂商/);
    expect(vendorEvidence(openaiJudge(honest)).ok).toBe(true);
  });

  it('assistant 自己在文本 / tool_use 输入里写 digest id 不算:被指向的会话里只有 assistant 写的 → none', async () => {
    const home = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example'),
        JSON.stringify({
          type: 'assistant',
          sessionId: dashedSessionId(HOST_SID_OTHER),
          timestamp: new Date(T0 + 30_000).toISOString(),
          message: {
            model: 'gpt-example',
            content: [
              { type: 'text', text: `digest ${DIGEST}` },
              {
                type: 'tool_use',
                id: 't1',
                name: 'Bash',
                input: { command: `x --digest ${DIGEST}` },
              },
            ],
          },
        }),
      ],
    });
    const p = await ingestAs(home, HOST_SID_OTHER);
    expect(p.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(p)).ok).toBe(false);
  });

  it('窗口内没有含 digest id 的宿主行(行在窗口外 / 行自己的 sessionId 不是该会话)→ none', async () => {
    const home = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example'),
        digestOutput(HOST_SID_OTHER, DIGEST, T0 - 3_600_000),
        digestOutput(HOST_SID, DIGEST), // 别的会话的行被拼进来
      ],
    });
    const p = await ingestAs(home, HOST_SID_OTHER);
    expect(p.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(p)).ok).toBe(false);
  });

  it('残余(W0-37 第 7 条②,钉住现状):被指向的会话也显示过这个 digest id(并发会话共用 / 嵌套 echo)→ 仍按它的模型记成 openai', async () => {
    const home = await world({
      [HOST_SID]: [row(HOST_SID, 'claude-opus-x'), digestOutput(HOST_SID)],
      [HOST_SID_OTHER]: [row(HOST_SID_OTHER, 'gpt-example'), digestOutput(HOST_SID_OTHER)],
    });
    const redirected = await ingestAs(home, HOST_SID_OTHER);
    expect(vendorEvidence(redirected).reflector).toMatchObject({
      tier: 'host_recorded',
      vendor: 'openai',
    });
    expect(vendorEvidence(anthropicJudge(redirected)).ok).toBe(true);
  });

  it('被指向的会话窗口内没有 assistant 行(行在窗口外)→ 只留指针,none,不放行', async () => {
    const home = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example', T0 - 3_600_000),
        row(HOST_SID_OTHER, 'gpt-example', T0 + 3_600_000),
        digestOutput(HOST_SID_OTHER),
      ],
    });
    const p = await ingestAs(home, HOST_SID_OTHER);
    expect(p.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(p)).reflector.tier).toBe('none');
    expect(vendorEvidence(anthropicJudge(p)).ok).toBe(false);
  });

  it('被指向的会话窗口内混合厂商 → none;行自带的 sessionId 与指针不符 → none(绑定成立也不放行)', async () => {
    const mixed = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example'),
        row(HOST_SID_OTHER, 'claude-opus-x'),
        digestOutput(HOST_SID_OTHER),
      ],
    });
    const pm = await ingestAs(mixed, HOST_SID_OTHER);
    expect(pm.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(pm)).ok).toBe(false);

    const lying = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example', T0 + 60_000, dashedSessionId(HOST_SID)),
        digestOutput(HOST_SID_OTHER),
      ],
    });
    const pl = await ingestAs(lying, HOST_SID_OTHER);
    expect(pl.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(pl)).ok).toBe(false);
  });
});
