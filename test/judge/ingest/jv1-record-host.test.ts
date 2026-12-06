/**
 * JV-1(W0-37):`judge --record-host` —— 给 session_declared 提案补写宿主记录(新提案的重读 / 存量旧提案的回填)。
 * 服务层(runHostRecord,假端口)+ 命令层(参数、输出、写入走锁与原子写、不碰终端)。全部合成数据。
 * 回填的两条底线:定位只是缩小候选,厂商只来自宿主文件里的模型字段;找不到 / 不唯一 / 读不出 / 推不出 → 不写、不放行。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { createJudgeIngestCommand, parseIngestArgs } from '../../../src/commands/judge-ingest.js';
import type { CommandContext } from '../../../src/commands/types.js';
import { ProposalSchema } from '../../../src/contracts/proposal.js';
import { reflectorEvidence } from '../../../src/contracts/vendor.js';
import type {
  HostAnchor,
  HostDiscoverResult,
  HostModelsResult,
  HostWindow,
} from '../../../src/host/types.js';
import {
  BACKFILL_LOCATE_AFTER_MS,
  BACKFILL_LOOKBACK_MS,
  runHostRecord,
  runIdTimeMs,
  type HostRecordDeps,
} from '../../../src/judge/host-record/service.js';
import {
  SAFE_STORE_FS,
  applyHostFields,
  assertOnlyHostKeysChanged,
} from '../../../src/judge/store.js';
import { readText } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import { HOST_SID, withHostRecorded } from '../../contracts/jv1-fixtures.js';
import { sessionDeclared, withReflectorConfirmed } from '../../contracts/n4-fixtures.js';
import { FROZEN_NOW, newWork, redactor, snapshot } from '../helpers.js';
import type { Work } from '../helpers.js';
import { FakeTty, noopSession, writeSessionProposal } from './fixtures.js';

const RUN = 'run-20261204T160837Z-2972b3';
const RUN_MS = Date.parse('2026-12-04T16:08:37Z');
const OK: HostModelsResult = { ok: true, models: ['claude-opus-x'], assistantLines: 4 };
const FOUND: HostDiscoverResult = { ok: true, sessionId: HOST_SID };

type Doc = Record<string, Record<string, unknown>>;

interface Rig {
  w: Work;
  /** run 目录名为 RUN 的 Work */
  w2: Work;
  files: string[];
}

/** 一个 run(目录名 = RUN、提案里的 run_id 也改成 RUN)里放若干 session_declared 提案 */
async function rig(
  specs: { id: string; target: string; patch?: (doc: Doc) => void }[],
): Promise<Rig> {
  const w = await newWork('jv1-rh-');
  const w2: Work = { ...w, runDir: path.join(w.state, 'reflect', RUN) };
  const files: string[] = [];
  for (const s of specs) {
    const a = await writeSessionProposal(w2, { id: s.id, target: s.target, layer: 'personal' });
    const doc = parse(await readText(a.file)) as Doc;
    doc['reflector']!['run_id'] = RUN;
    s.patch?.(doc);
    await safe.writeFile(w.io, a.file, stringify(doc, { lineWidth: 0 }), { mode: 0o600 });
    files.push(a.file);
  }
  return { w, w2, files };
}

interface Probe {
  reads: { sessionId: string; window: HostWindow; anchor: HostAnchor }[];
  discovers: { runId: string; window: HostWindow }[];
  locks: number;
  held: number;
}
function mkDeps(
  r: Rig,
  o: {
    read?: HostModelsResult | ((id: string) => HostModelsResult);
    discover?: HostDiscoverResult | (() => Promise<HostDiscoverResult>);
    storeFs?: HostRecordDeps['storeFs'];
  } = {},
): { deps: HostRecordDeps; probe: Probe } {
  const probe: Probe = { reads: [], discovers: [], locks: 0, held: 0 };
  const deps: HostRecordDeps = {
    io: r.w.io,
    redactor,
    now: () => FROZEN_NOW,
    kitVersion: '0.2.0',
    read: async (sessionId, window, anchor) => {
      probe.reads.push({ sessionId, window, anchor });
      const x = o.read ?? OK;
      return typeof x === 'function' ? x(sessionId) : x;
    },
    discover: async (runId, window) => {
      probe.discovers.push({ runId, window });
      const x = o.discover ?? FOUND;
      return typeof x === 'function' ? x() : x;
    },
    gate: async () => null,
    underLock: async (fn) => {
      probe.locks++;
      return fn({
        ...noopSession,
        assertHeld: async () => void probe.held++,
      });
    },
    ...(o.storeFs !== undefined ? { storeFs: o.storeFs } : {}),
  };
  return { deps, probe };
}

const load = async (file: string) => ProposalSchema.parse(parse(await readText(file)));
const STRIP = (doc: unknown): unknown => {
  const d = JSON.parse(JSON.stringify(doc)) as { reflector: Record<string, unknown> };
  delete d.reflector['host_session'];
  delete d.reflector['host_recorded'];
  return d;
};

describe('runIdTimeMs', () => {
  it('run-YYYYMMDDTHHMMSSZ-xxxxxx → 毫秒;别的形状 → undefined', () => {
    expect(runIdTimeMs(RUN)).toBe(RUN_MS);
    expect(runIdTimeMs('run-0001')).toBeUndefined();
    expect(runIdTimeMs('run-20261304T160837Z-2972b3')).toBeUndefined();
  });
});

describe('回填:无指针的存量提案按 run_id 定位唯一会话', () => {
  it('干跑:定位 + 读模型 + 推厂商 → would_record;不取锁、不写文件;窗口 = run 时间戳之前 15 分钟(定位窗口 = 之后 10 分钟)', async () => {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b' }]);
    const before = await snapshot(r.w2.runDir);
    const { deps, probe } = mkDeps(r);
    const out = await runHostRecord(deps, { runId: RUN, write: false, proposalFilter: [] });
    expect(out).toMatchObject({
      kind: 'report',
      write: false,
      written: 0,
      rows: [
        {
          id: '2026-12-04-002',
          status: 'would_record',
          vendor: 'anthropic',
          models: ['claude-opus-x'],
        },
      ],
    });
    expect(probe.locks).toBe(0);
    expect(probe.discovers).toEqual([
      { runId: RUN, window: { fromMs: RUN_MS, toMs: RUN_MS + BACKFILL_LOCATE_AFTER_MS } },
    ]);
    expect(probe.reads).toEqual([
      {
        sessionId: HOST_SID,
        window: { fromMs: RUN_MS - BACKFILL_LOOKBACK_MS, toMs: RUN_MS },
        // 绑定:被读会话在 [run 时间戳, +10 分钟] 内须有宿主写的、含 run=<id> 的工具结果
        anchor: {
          kind: 'run_id',
          id: RUN,
          window: { fromMs: RUN_MS, toMs: RUN_MS + BACKFILL_LOCATE_AFTER_MS },
        },
      },
    ]);
    expect(await snapshot(r.w2.runDir)).toEqual(before);
  });

  it('--write:取锁、逐条原子写;只多出 reflector.host_session / host_recorded;证据层级变 host_recorded;已有 judge 等其余字段原样', async () => {
    const r = await rig([
      {
        id: '2026-12-04-002',
        target: 'rule-b',
        // 已有的 schema 合法裁决(spawned openai):写回时不得丢、不得改
        patch: (doc) => {
          doc['judge'] = {
            provenance: 'spawned',
            hops: [{ hop: 'codex', vendor: 'openai', model: 'gpt-example', result: 'ok' }],
            provider: 'codex',
            vendor: 'openai',
            verdict: 'accept',
            overfit_risk: 'low',
            injection_suspected: false,
            conflicts: [],
            rule_sha256: 'a'.repeat(64),
          };
        },
      },
    ]);
    const orig = parse(await readText(r.files[0]!));
    expect((orig as { judge?: { vendor?: string } }).judge?.vendor).toBe('openai');
    const { deps, probe } = mkDeps(r);
    const out = await runHostRecord(deps, { runId: RUN, write: true, proposalFilter: [] });
    expect(out).toMatchObject({ kind: 'report', write: true, written: 1, failure: undefined });
    expect(probe.locks).toBe(1);
    expect(probe.held).toBeGreaterThan(0);
    const after = await load(r.files[0]!);
    expect(after.reflector.host_session).toMatchObject({
      host: 'claude_code',
      session_id: HOST_SID,
      window_from: new Date(RUN_MS - BACKFILL_LOOKBACK_MS).toISOString(),
      window_to: new Date(RUN_MS).toISOString(),
    });
    expect(reflectorEvidence(after).side).toEqual({
      tier: 'host_recorded',
      vendor: 'anthropic',
      model: 'claude-opus-x',
    });
    expect(STRIP(after)).toEqual(STRIP(orig));
    // 再跑一次:已有有效记录 → already,不再写
    const again = await runHostRecord(mkDeps(r).deps, {
      runId: RUN,
      write: true,
      proposalFilter: [],
    });
    expect(again).toMatchObject({ kind: 'report', written: 0, rows: [{ status: 'already' }] });
  });

  it('定位不到 / 不唯一 → unresolved(不写、不放行);读不出 / 推不出(混合厂商、unknown)同样', async () => {
    for (const [name, o] of [
      ['not_found', { discover: { ok: false, why: 'not_found' } as HostDiscoverResult }],
      ['ambiguous', { discover: { ok: false, why: 'ambiguous_session' } as HostDiscoverResult }],
      ['unreadable', { read: { ok: false, why: 'file_unsafe' } as HostModelsResult }],
      [
        'mixed',
        {
          read: {
            ok: true,
            models: ['claude-opus-x', 'gpt-example'],
            assistantLines: 2,
          } as HostModelsResult,
        },
      ],
      [
        'unknown',
        { read: { ok: true, models: ['zzz-unknown'], assistantLines: 1 } as HostModelsResult },
      ],
    ] as const) {
      const r = await rig([{ id: '2026-12-04-002', target: 'rule-b' }]);
      const before = await snapshot(r.w2.runDir);
      const out = await runHostRecord(mkDeps(r, o).deps, {
        runId: RUN,
        write: true,
        proposalFilter: [],
      });
      expect(out, name).toMatchObject({
        kind: 'report',
        written: 0,
        rows: [{ status: 'unresolved' }],
      });
      expect(await snapshot(r.w2.runDir), name).toEqual(before);
    }
  });

  it('run_id 读不出时间戳(如 run-0001)→ skipped,不去定位', async () => {
    const w = await newWork('jv1-rh-');
    await writeSessionProposal(w, { layer: 'personal' });
    const { deps, probe } = mkDeps({ w, w2: w, files: [] });
    const out = await runHostRecord(deps, { runId: 'run-0001', write: false, proposalFilter: [] });
    expect(out).toMatchObject({ rows: [{ status: 'skipped', why: 'run_id_unparsable' }] });
    expect(probe.discovers).toEqual([]);
  });
});

describe('回填:指针重读 / 跳过规则', () => {
  const pointer = (doc: Doc): void => {
    doc['reflector']!['host_session'] = {
      host: 'claude_code',
      session_id: HOST_SID,
      window_from: '2026-12-04T16:00:00.000Z',
      window_to: '2026-12-04T16:08:37.000Z',
    };
  };

  it('提案自带 host_session 指针:按它的会话与窗口重读,不再定位', async () => {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b', patch: pointer }]);
    const { deps, probe } = mkDeps(r);
    const out = await runHostRecord(deps, { runId: RUN, write: true, proposalFilter: [] });
    expect(out).toMatchObject({ written: 1, rows: [{ status: 'recorded' }] });
    expect(probe.discovers).toEqual([]);
    expect(probe.reads).toEqual([
      {
        sessionId: HOST_SID,
        window: {
          fromMs: Date.parse('2026-12-04T16:00:00Z'),
          toMs: Date.parse('2026-12-04T16:08:37Z'),
        },
        anchor: {
          kind: 'run_id',
          id: RUN,
          window: { fromMs: RUN_MS, toMs: RUN_MS + BACKFILL_LOCATE_AFTER_MS },
        },
      },
    ]);
  });

  it('指针指向的会话里没有含 run id 的宿主工具结果(读取器报 anchor_not_found)→ unresolved,不写;指针不能绕过绑定', async () => {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b', patch: pointer }]);
    const before = await snapshot(r.w2.runDir);
    const { deps } = mkDeps(r, { read: { ok: false, why: 'anchor_not_found' } });
    const out = await runHostRecord(deps, { runId: RUN, write: true, proposalFilter: [] });
    expect(out).toMatchObject({
      written: 0,
      rows: [{ status: 'unresolved', why: 'anchor_not_found' }],
    });
    expect(await snapshot(r.w2.runDir)).toEqual(before);
  });

  it('指针路径 run_id 读不出时间戳 → skipped(没有锚点窗口就不读)', async () => {
    const w = await newWork('jv1-rh-ptr-');
    const a = await writeSessionProposal(w, { layer: 'personal' });
    const doc = parse(await readText(a.file)) as Doc;
    pointer(doc);
    await safe.writeFile(w.io, a.file, stringify(doc, { lineWidth: 0 }), { mode: 0o600 });
    const { deps, probe } = mkDeps({ w, w2: w, files: [] });
    const out = await runHostRecord(deps, { runId: 'run-0001', write: false, proposalFilter: [] });
    expect(out).toMatchObject({ rows: [{ status: 'skipped', why: 'run_id_unparsable' }] });
    expect(probe.reads).toEqual([]);
  });

  it('已有 reflector.confirmed(存量人工确认)→ skipped,不碰;spawned 提案 → skipped;proposal 过滤只处理指定的', async () => {
    const r = await rig([
      {
        id: '2026-12-04-002',
        target: 'rule-b',
        patch: (d) => {
          const c = withReflectorConfirmed(sessionDeclared('claude'), {
            vendor: 'openai',
            model: 'gpt-example',
          }).reflector.confirmed;
          d['reflector']!['confirmed'] = c;
        },
      },
      { id: '2026-12-04-003', target: 'rule-c' },
    ]);
    const before = await readText(r.files[0]!);
    const out = await runHostRecord(mkDeps(r).deps, {
      runId: RUN,
      write: true,
      proposalFilter: [],
    });
    expect(out).toMatchObject({
      written: 1,
      rows: [
        { id: '2026-12-04-002', status: 'skipped', why: 'has_confirmed' },
        { id: '2026-12-04-003', status: 'recorded' },
      ],
    });
    expect(await readText(r.files[0]!)).toBe(before);
    const only = await runHostRecord(mkDeps(r).deps, {
      runId: RUN,
      write: false,
      proposalFilter: ['2026-12-04-003'],
    });
    expect(only).toMatchObject({ rows: [{ id: '2026-12-04-003' }] });
    expect((only as unknown as { rows: unknown[] }).rows).toHaveLength(1);
    expect(
      await runHostRecord(mkDeps(r).deps, { runId: RUN, write: false, proposalFilter: ['nope'] }),
    ).toEqual({
      kind: 'usage',
      reason: 'proposal_unknown',
    });
  });

  it('写前提案被改动(并发)→ 不覆盖,partial + state_invalid;其改动保留', async () => {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b' }]);
    const { deps } = mkDeps(r, {
      discover: async () => {
        // 定位期间(取锁之后、写之前)有人改了提案文件
        const t = await readText(r.files[0]!);
        await safe.writeFile(r.w.io, r.files[0]!, `${t}# edited\n`, { mode: 0o600 });
        return FOUND;
      },
    });
    const out = await runHostRecord(deps, { runId: RUN, write: true, proposalFilter: [] });
    expect(out).toMatchObject({ kind: 'report', written: 0, failure: 'state_invalid' });
    expect(await readText(r.files[0]!)).toContain('# edited');
    expect((await readText(r.files[0]!)).includes('host_recorded')).toBe(false);
  });
});

describe('写后回读', () => {
  it('落盘内容与预期序列化不一致(存储层写歪了)→ 不算写成功:failure=state_invalid,written=0', async () => {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b' }]);
    const storeFs = {
      ...SAFE_STORE_FS,
      writeFile: (io: HostRecordDeps['io'], t: string, data: string, o: { mode: number }) =>
        SAFE_STORE_FS.writeFile(io, t, `${data}# tampered\n`, o),
    };
    const out = await runHostRecord(mkDeps(r, { storeFs }).deps, {
      runId: RUN,
      write: true,
      proposalFilter: [],
    });
    expect(out).toMatchObject({ kind: 'report', written: 0, failure: 'state_invalid' });
  });
});

describe('写原语 applyHostFields', () => {
  const raw = (): Record<string, unknown> =>
    JSON.parse(JSON.stringify(sessionDeclared('claude'))) as Record<string, unknown>;
  it('只追加 reflector.host_*;改了别的字段(哪怕经 assertOnlyHostKeysChanged 直接比较)就抛', () => {
    const base = raw();
    const rec = withHostRecorded(sessionDeclared('claude')).reflector;
    const next = applyHostFields(base, {
      host_session: rec.host_session,
      host_recorded: rec.host_recorded,
    });
    expect((next['reflector'] as Record<string, unknown>)['host_recorded']).toBeDefined();
    expect(() => assertOnlyHostKeysChanged(base, next)).not.toThrow();
    expect(() => assertOnlyHostKeysChanged(base, { ...next, rationale: 'changed' })).toThrow();
    expect(() =>
      assertOnlyHostKeysChanged(base, {
        ...next,
        reflector: { ...(next['reflector'] as object), vendor: 'openai' },
      }),
    ).toThrow();
    expect(() => assertOnlyHostKeysChanged(base, { ...next, judge: {} })).toThrow();
  });
});

describe('命令层 judge --record-host', () => {
  async function setup(o: { read?: HostModelsResult; discover?: HostDiscoverResult } = {}) {
    const r = await rig([{ id: '2026-12-04-002', target: 'rule-b' }]);
    const tty = new FakeTty();
    const out: string[] = [];
    const err: string[] = [];
    const reads: string[] = [];
    const ctxOf = (argv: string[]): CommandContext => ({
      argv,
      io: r.w.io,
      overlayPath: undefined,
      env: { HOME: r.w.dir, KIT_TMP: r.w.dir, KIT_STATE_DIR: r.w.state, PATH: '/usr/bin:/bin' },
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      readStdin: async () => {
        reads.push('stdin');
        return { text: '', tooLarge: false };
      },
    });
    const cmd = createJudgeIngestCommand({
      tty,
      stdinIsTty: () => false,
      redactor,
      now: () => FROZEN_NOW,
      resolveHead: () => r.w.head,
      hostRead: async () => o.read ?? OK,
      hostDiscover: async () => o.discover ?? FOUND,
    });
    return { r, tty, out, err, reads, ctxOf, cmd };
  }

  it('参数:--record-host 与 --ingest / --confirm-reflector 互斥;--replace 不可用;--proposal 可用;--write 不需要终端', () => {
    const e = (argv: string[]) => parseIngestArgs(argv).error;
    expect(
      parseIngestArgs(['--record-host', '--run', RUN, '--proposal', 'a', '--write']),
    ).toMatchObject({
      mode: 'record_host',
      write: true,
      proposals: ['a'],
      error: undefined,
    });
    expect(e(['--record-host', '--ingest', '-', '--run', RUN])).toBe('mode_conflict');
    expect(e(['--record-host', '--confirm-reflector', '--run', RUN, '--write'])).toBe(
      'mode_conflict',
    );
    expect(e(['--record-host', '--run', RUN, '--replace'])).toBe('mode_conflict');
    expect(e(['--record-host', '--run', RUN, '--run-llm'])).toBe('mode_conflict');
    expect(e(['--record-host'])).toBe('missing:--run');
    expect(e(['--record-host', '--run', '../x'])).toBe('bad_run');
  });

  it('干跑 --json:退出 0,零写入,不开终端、不读 stdin;--write:写入,仍不开终端、不读 stdin(与已停用的人工键入无关)', async () => {
    const s = await setup();
    const before = await snapshot(s.r.w2.runDir);
    expect(await s.cmd.run(s.ctxOf(['--record-host', '--run', RUN, '--json']))).toBe(0);
    expect(JSON.parse(s.out.join(''))).toMatchObject({
      result: 'dry',
      run_id: RUN,
      written: 0,
      unresolved: 0,
      rows: [
        {
          id: '2026-12-04-002',
          status: 'would_record',
          vendor: 'anthropic',
          models: ['claude-opus-x'],
        },
      ],
    });
    expect(await snapshot(s.r.w2.runDir)).toEqual(before);
    s.out.length = 0;
    expect(await s.cmd.run(s.ctxOf(['--record-host', '--run', RUN, '--write']))).toBe(0);
    expect(s.out.join('')).toContain('mode=write written=1 unresolved=0');
    expect(s.out.join('')).toContain('proposal=2026-12-04-002 status=recorded vendor=anthropic');
    expect(s.err.join('')).toBe('');
    expect(s.tty.opened).toBe(0);
    expect(s.reads).toEqual([]);
    const after = await load(s.r.files[0]!);
    expect(reflectorEvidence(after).side.tier).toBe('host_recorded');
  });

  it('读不出:--write 也不写,exit 0 且 unresolved=1(人看得见,不静默)', async () => {
    const s = await setup({ read: { ok: false, why: 'ambiguous_session' } });
    const before = await snapshot(s.r.w2.runDir);
    expect(await s.cmd.run(s.ctxOf(['--record-host', '--run', RUN, '--write']))).toBe(0);
    expect(s.out.join('')).toContain('unresolved=1');
    expect(s.out.join('')).toContain('why=ambiguous_session');
    expect(await snapshot(s.r.w2.runDir)).toEqual(before);
  });

  it('用法错:不存在的 run → bad_run;不存在的 --proposal → host_proposal_unknown', async () => {
    const s = await setup();
    expect(
      await s.cmd.run(s.ctxOf(['--record-host', '--run', 'run-20261204T000000Z-aaaaaa'])),
    ).toBe(2);
    expect(s.err.join('')).toBe('JUDGE_USAGE reason=bad_run\n');
    s.err.length = 0;
    expect(await s.cmd.run(s.ctxOf(['--record-host', '--run', RUN, '--proposal', 'nope']))).toBe(2);
    expect(s.err.join('')).toBe('JUDGE_USAGE reason=host_proposal_unknown\n');
  });
});
