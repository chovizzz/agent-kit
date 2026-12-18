import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertLocalOnly,
  captureReceipts,
  launchCapture,
  makeCaptureRootVerifier,
} from '../../src/leakscan/capture-map.js';
import { LEAK_REASONS } from '../../src/leakscan/types.js';
import {
  CAPTURE_CHANNELS,
  type CapturePort,
  type CaptureReceiptData,
  type CaptureSession,
  type LaunchRequest,
  type LaunchResult,
} from '../../src/ports/capture.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import { synth } from './env.js';
import { guardOf, makeWorld, reasonOf, TOOL_REPO } from './seal-env.js';

const MARK = `kwmark${synth('capture-map', 12)}`;
const REQ = {} as LaunchRequest;

const receiptsOk = (): Record<(typeof CAPTURE_CHANNELS)[number], CaptureReceiptData> =>
  Object.fromEntries(
    CAPTURE_CHANNELS.map((c) => [
      c,
      {
        channel_id: c,
        root_sha256: sha256Hex(`/r/${c}`),
        closed: true as const,
        capture_id: sha256Hex(`id:${c}`),
      },
    ]),
  ) as Record<(typeof CAPTURE_CHANNELS)[number], CaptureReceiptData>;
const sessionOf = (over: Partial<CaptureSession> = {}): CaptureSession => ({
  roots: Object.fromEntries(CAPTURE_CHANNELS.map((c) => [c, `/r/${c}`])) as CaptureSession['roots'],
  outcome: { exit_code: 0, signal: null },
  receipts: async () => receiptsOk(),
  groupAlive: async () => false,
  ...over,
});
const portOf = (r: () => Promise<LaunchResult>): CapturePort => ({ launch: r });

describe('采集接线:launchCapture / captureReceipts / assertLocalOnly', () => {
  it('LEAK_REASONS 只增三项:launch_refused / capture_failed / unsupported_location', () => {
    for (const r of ['launch_refused', 'capture_failed', 'unsupported_location'])
      expect(LEAK_REASONS).toContain(r);
    expect(new Set(LEAK_REASONS).size).toBe(LEAK_REASONS.length);
  });

  it('launch 的判别联合 -> 会话 / 封闭 reason(refused -> launch_refused;failed、aborted -> capture_failed)', async () => {
    const s = sessionOf();
    expect(
      await launchCapture(
        portOf(async () => ({ kind: 'ok', session: s })),
        REQ,
      ),
    ).toBe(s);
    const reasons: Array<[LaunchResult, string]> = [
      [{ kind: 'refused' }, 'launch_refused'],
      [{ kind: 'failed' }, 'capture_failed'],
      [{ kind: 'aborted' }, 'capture_failed'],
    ];
    for (const [r, want] of reasons)
      expect(
        reasonOf(
          await settled(
            launchCapture(
              portOf(async () => r),
              REQ,
            ),
          ),
        ),
        want,
      ).toBe(want);
  });

  it('端口抛出的值 / 形状不对的返回 -> capture_failed;错误不带标记、不带 cause', async () => {
    const bad: Array<() => Promise<LaunchResult>> = [
      async () => {
        throw new Error(MARK);
      },
      async () => ({ kind: 'ok' }) as unknown as LaunchResult,
      async () => null as unknown as LaunchResult,
      async () => ({ kind: MARK }) as unknown as LaunchResult,
    ];
    for (const f of bad) {
      const r = await settled(launchCapture(portOf(f), REQ));
      expect(reasonOf(r)).toBe('capture_failed');
      if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message })).not.toContain(MARK);
    }
  });

  it('captureReceipts:6 个凭据;缺一个 / 频道错位 / capture_id 重复 / 形状不对 / receipts() 抛 -> capture_failed', async () => {
    const good = await captureReceipts(sessionOf());
    expect(Object.keys(good).sort()).toEqual([...CAPTURE_CHANNELS].sort());
    const tweak = (f: (r: Record<string, unknown>) => void) =>
      sessionOf({
        receipts: async () => {
          const r = receiptsOk() as unknown as Record<string, unknown>;
          f(r);
          return r as never;
        },
      });
    const cases: Array<[string, CaptureSession]> = [
      ['missing', tweak((r) => delete r['logs'])],
      [
        'wrong channel',
        tweak((r) => (r['logs'] = { ...(r['logs'] as object), channel_id: 'pr_draft' })),
      ],
      [
        'dup id',
        tweak(
          (r) =>
            (r['logs'] = {
              ...(r['logs'] as object),
              capture_id: (r['pr_draft'] as { capture_id: string }).capture_id,
            }),
        ),
      ],
      ['short id', tweak((r) => (r['logs'] = { ...(r['logs'] as object), capture_id: 'abc' }))],
      ['not closed', tweak((r) => (r['logs'] = { ...(r['logs'] as object), closed: false }))],
      [
        'throws',
        sessionOf({
          receipts: async () => {
            throw new Error(MARK);
          },
        }),
      ],
    ];
    for (const [name, s] of cases) {
      const r = await settled(captureReceipts(s));
      expect(reasonOf(r), name).toBe('capture_failed');
      if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message }), name).not.toContain(MARK);
    }
  });

  it('assertLocalOnly:local 通过;remote -> unsupported_location;其余值 -> internal', () => {
    const reason = (v: unknown): string | undefined => {
      try {
        assertLocalOnly(v);
        return undefined;
      } catch (e) {
        return (e as { detail?: { reason?: string } }).detail?.reason;
      }
    };
    expect(reason('local')).toBeUndefined();
    expect(reason('remote')).toBe('unsupported_location');
    fc.assert(
      fc.property(
        fc.anything().filter((v) => v !== 'local' && v !== 'remote'),
        (v) => reason(v) === 'internal',
      ),
      { numRuns: 100 },
    );
  });
});

describe('捕获根核验器(DurableFs 内存世界;真盘用例见 capture-spawn.test.ts)', () => {
  const mk = (over: { guard?: ReturnType<typeof guardOf> } = {}) => {
    const fs = makeWorld();
    fs.mkdirp('/capr', 0o700);
    fs.mkdirp('/w/data');
    fs.commit();
    const verify = makeCaptureRootVerifier({
      fs,
      guard: over.guard ?? guardOf(fs),
      uid: fs.uid,
      control_root: '/ctrl',
      surface_roots: [
        { channel_id: 'data_dir', root: '/w/data' },
        { channel_id: 'tool_worktree', root: TOOL_REPO },
      ],
    });
    return { fs, verify };
  };

  it('合格的捕获根通过;在工具仓库内 / 含控制根 / 在面内 / 权限过宽 / 不存在 -> launch_refused', async () => {
    const { fs, verify } = mk();
    await expect(verify('/capr', TOOL_REPO)).resolves.toBeUndefined();
    fs.mkdirp('/repo/in', 0o700);
    fs.mkdirp('/w/data/in', 0o700);
    fs.mkdirp('/wide', 0o755);
    for (const root of ['/repo/in', '/w/data/in', '/ctrl', '/wide', '/nope', '/'])
      expect(reasonOf(await settled(verify(root, TOOL_REPO))), root).toBe('launch_refused');
  });

  it('守卫抛出的值(带标记)不外传:只有 launch_refused', async () => {
    const fs = makeWorld();
    fs.mkdirp('/capr', 0o700);
    const guard = {
      checkOutput: async (): Promise<string> => {
        throw new Error(MARK);
      },
      checkDirPerms: async (): Promise<void> => undefined,
    };
    const verify = makeCaptureRootVerifier({
      fs,
      guard: guard as never,
      uid: fs.uid,
      control_root: '/ctrl',
      surface_roots: [{ channel_id: 'tool_worktree', root: TOOL_REPO }],
    });
    const r = await settled(verify('/capr', TOOL_REPO));
    expect(reasonOf(r)).toBe('launch_refused');
    if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message })).not.toContain(MARK);
  });
});
