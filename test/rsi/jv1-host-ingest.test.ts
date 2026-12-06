/**
 * JV-1(W0-37):`reflect --ingest` 落盘时记录产出会话,并在读得出时写下宿主记录。
 * 世界与 digest 沿用 A4 夹具;宿主端口用假实现(记录调用入参),不读任何真实会话。
 * 合同:只有 `--agent claude` 且端口给出合法会话 id 才读;读不出 / 推不出 → 只留指针,ingest 照常成功;厂商证据只来自读到的模型。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { runReflectIngest, type IngestCommandDeps } from '../../src/commands/reflect-ingest.js';
import type { CommandContext } from '../../src/commands/types.js';
import { ProposalSchema, type Proposal } from '../../src/contracts/proposal.js';
import { reflectorEvidence } from '../../src/contracts/vendor.js';
import type {
  HostAnchor,
  HostIngestPort,
  HostModelsResult,
  HostWindow,
} from '../../src/host/types.js';
import { readText } from '../../src/io/read-fs.js';
import { draft } from '../fixtures/reflect/world.js';
import { HOST_SID } from '../contracts/jv1-fixtures.js';
import { DIGEST_ARGS, digestCmd, makeA4World, parseDigest, type A4World } from './a4-fixture.js';

const one = draft({
  id: 'rule-rotate-credentials-0',
  title: 'rotate credentials',
  do: 'rotate the credentials quarterly and keep them carefully for the whole team.',
  why: 'Skipping rotate on credentials caused outages 0 times and wasted the whole quarterly cycle.',
  verify: 'The credentials rotate step is visible in the release checklist 0.',
  signature: { type: 'phrase', pattern: 'zzrotate0' },
  rationale: 'Several sessions asked to rotate credentials quarterly.',
});

async function issue(w: A4World, agent = 'claude'): Promise<string> {
  const r = await digestCmd(w, DIGEST_ARGS(agent));
  if (r.code !== 0) throw new Error(`digest 失败:${r.err}`);
  return parseDigest(r.out).digest_id;
}

interface FakeHost {
  port: HostIngestPort;
  calls: { sessionId: string; window: HostWindow; anchor: HostAnchor }[];
}
function fakeHost(sessionId: string | undefined, result: HostModelsResult | 'throw'): FakeHost {
  const calls: FakeHost['calls'] = [];
  return {
    calls,
    port: {
      sessionId: () => sessionId,
      read: async (id, window, anchor) => {
        calls.push({ sessionId: id, window, anchor });
        if (result === 'throw') throw new Error('boom');
        return result;
      },
    },
  };
}

async function ingestWith(
  w: A4World,
  digestId: string,
  host: HostIngestPort | undefined,
  agent = 'claude',
): Promise<{ code: number; err: string; proposal: Proposal; run: string }> {
  let out = '';
  let err = '';
  const ctx: CommandContext = {
    argv: [],
    io: w.s.io,
    env: w.env,
    overlayPath: undefined,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
    readStdin: async () => ({ text: JSON.stringify({ proposals: [one] }), tooLarge: false }),
  };
  const deps: IngestCommandDeps = {
    clock: () => new Date(w.s.clock.t),
    ...(host !== undefined ? { ingest: { host } } : {}),
  };
  const code = await runReflectIngest(
    ctx,
    {
      ingestValue: '-',
      digest: digestId,
      agents: [agent],
      owner: '@tester',
      json: true,
      conflict: false,
    },
    deps,
  );
  const parsed = JSON.parse(out) as { run_id: string | null; proposals: string[] };
  const run = parsed.run_id ?? '';
  const proposal =
    run === ''
      ? ({} as Proposal)
      : ProposalSchema.parse(
          parseYaml(
            await readText(
              path.join(w.s.state, 'reflect', run, 'proposals', `${parsed.proposals[0]}.yaml`),
            ),
          ),
        );
  return { code, err, proposal, run };
}

const OK: HostModelsResult = { ok: true, models: ['claude-opus-x'], assistantLines: 3 };

describe('ingest 记录宿主会话', () => {
  it('claude + 合法会话 id + 读到单一模型 → host_session 指针 + host_recorded;厂商证据 host_recorded / anthropic;窗口 = digest 前 1 分钟 .. 现在', async () => {
    const w = await makeA4World('jv1-ing-ok-');
    const id = await issue(w);
    const issuedAt = w.s.clock.t;
    w.s.clock.t += 30_000;
    const host = fakeHost(HOST_SID, OK);
    const r = await ingestWith(w, id, host.port);
    expect([r.code, r.err]).toEqual([0, '']);
    // 绑定锚点 = 本次 ingest 的 digest id,窗口与取样窗口相同(环境变量给的会话必须在窗口内有宿主写的、含该 id 的工具结果)
    const win = { fromMs: issuedAt - 60_000, toMs: w.s.clock.t };
    expect(host.calls).toEqual([
      { sessionId: HOST_SID, window: win, anchor: { kind: 'digest_id', id, window: win } },
    ]);
    const rf = r.proposal.reflector;
    expect(rf.host_session).toEqual({
      host: 'claude_code',
      session_id: HOST_SID,
      window_from: new Date(issuedAt - 60_000).toISOString(),
      window_to: new Date(w.s.clock.t).toISOString(),
    });
    expect(rf.host_recorded).toMatchObject({
      vendor: 'anthropic',
      models: ['claude-opus-x'],
      session_id: HOST_SID,
      method: 'host_session_file',
    });
    // 自报字段保持 A4 的原样(provider=session / vendor=unknown / model=undeclared),宿主记录与它们无关
    expect([rf.provider, rf.vendor, rf.model, rf.provenance]).toEqual([
      'session',
      'unknown',
      'undeclared',
      'session_declared',
    ]);
    expect(reflectorEvidence(r.proposal).side).toEqual({
      tier: 'host_recorded',
      vendor: 'anthropic',
      model: 'claude-opus-x',
    });
  });

  it('读不出 / 推不出 → 只留指针,ingest 仍成功,证据 none(读取失败、混合厂商、unknown 模型、抛错)', async () => {
    const cases: [string, HostModelsResult | 'throw'][] = [
      ['not_found', { ok: false, why: 'not_found' }],
      ['anchor_not_found', { ok: false, why: 'anchor_not_found' }],
      ['mixed', { ok: true, models: ['claude-opus-x', 'gpt-example'], assistantLines: 2 }],
      ['unknown', { ok: true, models: ['zzz-unknown'], assistantLines: 1 }],
      ['throw', 'throw'],
    ];
    for (const [name, res] of cases) {
      const w = await makeA4World(`jv1-ing-${name}-`);
      const id = await issue(w);
      const r = await ingestWith(w, id, fakeHost(HOST_SID, res).port);
      expect([r.code, r.err], name).toEqual([0, '']);
      expect(r.proposal.reflector.host_session?.session_id, name).toBe(HOST_SID);
      expect(r.proposal.reflector.host_recorded, name).toBeUndefined();
      expect(reflectorEvidence(r.proposal).side.tier, name).toBe('none');
    }
  });

  it('没有宿主会话(端口缺省 / 会话 id 缺失)→ 不读、不写 host_*;提案形状与改前逐字段相同', async () => {
    const w = await makeA4World('jv1-ing-none-');
    const r0 = await ingestWith(w, await issue(w), undefined);
    expect(r0.proposal.reflector).not.toHaveProperty('host_session');
    expect(r0.proposal.reflector).not.toHaveProperty('host_recorded');
    const w2 = await makeA4World('jv1-ing-noid-');
    const host = fakeHost(undefined, OK);
    const r1 = await ingestWith(w2, await issue(w2), host.port);
    expect(host.calls).toEqual([]);
    expect(r1.proposal.reflector).not.toHaveProperty('host_session');
  });

  it('--agent 不是 claude(codex)→ 不读宿主文件,不写 host_*(环境里残留的 Claude 会话 id 不能给别的 agent 背书)', async () => {
    const w = await makeA4World('jv1-ing-codex-');
    const host = fakeHost(HOST_SID, OK);
    const r = await ingestWith(w, await issue(w, 'codex'), host.port, 'codex');
    expect([r.code, r.err]).toEqual([0, '']);
    expect(host.calls).toEqual([]);
    expect(r.proposal.reflector).not.toHaveProperty('host_session');
    expect(reflectorEvidence(r.proposal).side.tier).toBe('none');
  });

  it('digest 之前的行(别的模型)不进窗口:窗口起点 = digest 签发时间 − 1 分钟,不是 0', async () => {
    const w = await makeA4World('jv1-ing-window-');
    const id = await issue(w);
    const host = fakeHost(HOST_SID, OK);
    await ingestWith(w, id, host.port);
    const win = host.calls[0]!.window;
    expect(win.fromMs).toBeGreaterThan(0);
    expect(win.toMs - win.fromMs).toBe(60_000);
  });
});
