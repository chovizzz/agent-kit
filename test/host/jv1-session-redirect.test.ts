/**
 * JV-1(W0-37 第 7 条②)实证:`CLAUDE_CODE_SESSION_ID` 只是「读哪个会话」的指针,由调用方环境给出。
 * 本文件用真实的读取器(临时目录里的合成会话文件)+ 真实的 `planHostRecord` + 真实的 `vendorEvidence`,把「指针被指向别的会话」能走多远钉成用例:
 *  - 厂商只来自被读文件里窗口内的 assistant `message.model`;指针指向的会话里没有窗口内的行 / 混合厂商 / 行的 sessionId 不符 → none,不放行;
 *  - 指向的会话在窗口内全是**别家模型**时,记录就是别家厂商(残余:Claude Code 经网关可写出非 Anthropic 的模型串,
 *    所以「会话文件的厂商恒为 anthropic」不成立)——此时同厂商的裁判会被算成跨厂商。该用例钉住的是已登记的残余(W0-37 第 7 条②),
 *    不是期望行为;若以后收紧(例如把会话 id 绑定到 digest 签发会话),须同步改契约与本用例。
 *  - 同一提案没有被改指向(指针 = 真会话)时,同厂商裁判不放行(正向对照)。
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

const row = (sid: string, model: string, at = T0 + 60_000, rowSid = dashedSessionId(sid)): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: rowSid,
    timestamp: new Date(at).toISOString(),
    message: { content: [{ type: 'text', text: 'ok' }], model },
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
    read: (sessionId, window) => readClaudeSessionModels({ home, sessionId, window }),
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
  it('正向对照:指针 = 产出会话(anthropic 模型):anthropic 裁判不放行(同厂商),openai 裁判放行', async () => {
    const home = await world({ [HOST_SID]: [row(HOST_SID, 'claude-opus-x')] });
    const p = await ingestAs(home, HOST_SID);
    expect(vendorEvidence(p).reflector).toMatchObject({ tier: 'host_recorded', vendor: 'anthropic' });
    expect(vendorEvidence(anthropicJudge(p)).ok).toBe(false);
    expect(vendorEvidence(openaiJudge(p)).ok).toBe(true);
  });

  it('残余(W0-37 第 7 条②,钉住现状):指针被指向窗口内全是 openai 模型的并发会话 → 记成 openai;anthropic 裁判被算成跨厂商', async () => {
    const home = await world({
      [HOST_SID]: [row(HOST_SID, 'claude-opus-x')],
      [HOST_SID_OTHER]: [row(HOST_SID_OTHER, 'gpt-example')],
    });
    const redirected = await ingestAs(home, HOST_SID_OTHER);
    expect(vendorEvidence(redirected).reflector).toMatchObject({
      tier: 'host_recorded',
      vendor: 'openai',
    });
    expect(vendorEvidence(anthropicJudge(redirected)).ok).toBe(true);
    // 同一个世界里指针没被改指向:同一个裁判不放行
    const honest = await ingestAs(home, HOST_SID);
    expect(vendorEvidence(anthropicJudge(honest)).ok).toBe(false);
  });

  it('被指向的会话窗口内没有 assistant 行(行在窗口外)→ 只留指针,none,不放行', async () => {
    const home = await world({
      [HOST_SID_OTHER]: [
        row(HOST_SID_OTHER, 'gpt-example', T0 - 3_600_000),
        row(HOST_SID_OTHER, 'gpt-example', T0 + 3_600_000),
      ],
    });
    const p = await ingestAs(home, HOST_SID_OTHER);
    expect(p.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(p)).reflector.tier).toBe('none');
    expect(vendorEvidence(anthropicJudge(p)).ok).toBe(false);
  });

  it('被指向的会话窗口内混合厂商 → none;行自带的 sessionId 与指针不符 → none', async () => {
    const mixed = await world({
      [HOST_SID_OTHER]: [row(HOST_SID_OTHER, 'gpt-example'), row(HOST_SID_OTHER, 'claude-opus-x')],
    });
    const pm = await ingestAs(mixed, HOST_SID_OTHER);
    expect(pm.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(pm)).ok).toBe(false);

    const lying = await world({
      [HOST_SID_OTHER]: [row(HOST_SID_OTHER, 'gpt-example', T0 + 60_000, dashedSessionId(HOST_SID))],
    });
    const pl = await ingestAs(lying, HOST_SID_OTHER);
    expect(pl.reflector.host_recorded).toBeUndefined();
    expect(vendorEvidence(anthropicJudge(pl)).ok).toBe(false);
  });
});
