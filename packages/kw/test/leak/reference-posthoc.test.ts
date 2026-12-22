/**
 * KW6 6r1 事后引用入口(CONTRACT §20.13a B):不收调用方凭据,自己按固定布局复核采集运行目录;
 * 之后与 `authorizeReference` 同一份实现。内部判别 already_void / new_hit / prefix_changed 以本次原子写入成功为准。
 */
import { describe, expect, it } from 'vitest';
import { NAME_OF } from '../../src/adapters/capture-protocol.js';
import { CAPTURE_ROOT_NAMES } from '../../src/leakscan/capture-map.js';
import {
  authorizeReferenceAfterRun,
  voidRunForUploadHit,
  type AuthorizeAfterRunInput,
} from '../../src/leakscan/reference.js';
import type { SealedRun } from '../../src/leakscan/sealed-run.js';
import { loadWordSources } from '../../src/leakscan/words.js';
import { settled } from '../helpers/settled.js';
import {
  CAP,
  CAPTURE_ROOTS,
  CTRL,
  DATA,
  OUT,
  RUN,
  STORE,
  TOOL,
  VOID,
  realWorld,
  type RealWorld,
} from '../remote/real-env.js';
import { ENDPOINT, PROBE, SAMPLE_A, SAMPLES_PATH } from './env.js';
import { clockOf, guardOf, idsOf, outcomeOf, failedWith } from './seal-env.js';

async function inputOf(
  w: RealWorld,
  over: Partial<AuthorizeAfterRunInput> = {},
): Promise<AuthorizeAfterRunInput> {
  const fs = w.fs;
  return {
    fs,
    vocab: await loadWordSources({
      fs,
      samplesPath: SAMPLES_PATH,
      uid: fs.uid,
      keySource: () => PROBE,
      endpoint: ENDPOINT,
    }),
    run: await w.loadRun(),
    surfaces: { data_dir: DATA, storage_root: STORE, external_out: OUT, tool_worktree: TOOL },
    capture_root: CAP,
    control_root: CTRL,
    guard: guardOf(fs, TOOL),
    uid: fs.uid,
    toolRepoRoot: TOOL,
    clock: clockOf(),
    ids: idsOf(700),
    ...over,
  };
}
const decide = async (w: RealWorld, over: Partial<AuthorizeAfterRunInput> = {}) => {
  const r = await settled(authorizeReferenceAfterRun(await inputOf(w, over)));
  return r.ok ? r.value : outcomeOf(r);
};
const voidOf = (w: RealWorld): unknown =>
  w.fs.exists(VOID) ? (JSON.parse(w.fs.text(VOID)) as { reason: string }).reason : null;

describe('采集根固定名', () => {
  it('CAPTURE_ROOT_NAMES 与采集适配器 NAME_OF 逐项相同', () => {
    expect({ ...CAPTURE_ROOT_NAMES }).toEqual({ ...NAME_OF });
    expect(Object.isFrozen(CAPTURE_ROOT_NAMES)).toBe(true);
  });
});

describe('authorizeReferenceAfterRun', () => {
  it('活跃面未变 -> authorized,不写任何文件', async () => {
    const w = await realWorld();
    const n = w.fs.n;
    const d = await decide(w);
    expect(d).toMatchObject({ kind: 'authorized', auth: { run_id: RUN } });
    expect([w.fs.n, w.fs.exists(VOID)]).toEqual([n, false]);
  });

  it('M-RC-POSTHOC-CAPTURE-ROOT:捕获根不过控制目录核验(权限放宽 / 与面相交)-> receipt_missing,不写作废', async () => {
    const a = await realWorld();
    a.fs.setMode(CAP, 0o755);
    const b = await realWorld();
    expect([
      await decide(a),
      await decide(b, {
        surfaces: { data_dir: DATA, storage_root: STORE, external_out: CAP, tool_worktree: TOOL },
      }),
    ]).toEqual([failedWith('receipt_missing'), failedWith('receipt_missing')]);
    expect([a.fs.exists(VOID), b.fs.exists(VOID)]).toEqual([false, false]);
  });

  it('M-RC-POSTHOC-CAPTURE-SHAPE:运行目录 / 六个根逐个核类型、权限、存在 -> receipt_missing', async () => {
    const muts: Array<(w: RealWorld) => void> = [
      (w) => w.fs.setMode(`${CAP}/${RUN}`, 0o750),
      (w) => w.fs.setMode(CAPTURE_ROOTS.proc_stderr, 0o640),
      (w) => w.fs.setMode(CAPTURE_ROOTS.batch_artifacts, 0o755),
      (w) => w.fs.remove(CAPTURE_ROOTS.error_output),
      (w) => {
        w.fs.remove(CAPTURE_ROOTS.pr_draft);
        w.fs.writeFile(CAPTURE_ROOTS.pr_draft, 'now a file\n', 0o600);
      },
      (w) => w.fs.setUid(CAPTURE_ROOTS.logs, 4242),
    ];
    const got: unknown[] = [];
    for (const m of muts) {
      const w = await realWorld();
      m(w);
      got.push(await decide(w));
    }
    expect(got).toEqual(muts.map(() => failedWith('receipt_missing')));
  });

  it('面的根与封存记录不符 / 多给未知面 -> coverage_mismatch,不写作废', async () => {
    const w = await realWorld();
    w.fs.mkdirp('/w/out2');
    expect([
      await decide(w, {
        surfaces: {
          data_dir: DATA,
          storage_root: STORE,
          external_out: '/w/out2',
          tool_worktree: TOOL,
        },
      }),
      await decide(w, {
        surfaces: {
          data_dir: DATA,
          storage_root: STORE,
          external_out: OUT,
          tool_worktree: TOOL,
          logs: '/w/x',
        } as never,
      }),
      await decide(w, { surfaces: { data_dir: DATA, storage_root: STORE, external_out: OUT } }),
    ]).toEqual([
      failedWith('coverage_mismatch'),
      failedWith('coverage_mismatch'),
      failedWith('coverage_mismatch'),
    ]);
    expect(w.fs.exists(VOID)).toBe(false);
  });

  it('M-RC-REF-AUTH:新命中 -> new_hit 并写 hit;再调用 -> already_void(不推断)', async () => {
    const w = await realWorld();
    w.fs.append(`${CAPTURE_ROOTS.logs}/l.txt`, ` ${SAMPLE_A}`);
    expect(await decide(w)).toEqual({ kind: 'void', cause: 'new_hit' });
    expect(voidOf(w)).toBe('hit');
    expect(await decide(w)).toEqual({ kind: 'void', cause: 'already_void' });
  });

  it('M-RC-REF-AUTH:改写既有字节 -> prefix_changed 并写 prefix_changed', async () => {
    const w = await realWorld();
    const b = Buffer.from(w.fs.bytes(CAPTURE_ROOTS.proc_stdout));
    b[0] = (b[0] as number) ^ 0x01;
    w.fs.overwrite(CAPTURE_ROOTS.proc_stdout, b);
    expect(await decide(w)).toEqual({ kind: 'void', cause: 'prefix_changed' });
    expect(voidOf(w)).toBe('prefix_changed');
  });

  it('M-RC-REF-AUTH:写入时作废记录被并发写入抢先 -> already_void,原记录不被覆盖', async () => {
    const w = await realWorld();
    w.fs.append(`${CAPTURE_ROOTS.logs}/l.txt`, ` ${SAMPLE_A}`);
    let raced = false;
    w.fs.hook = (e) => {
      if (!raced && e.phase === 'before' && e.op === 'link' && e.path.endsWith('void.json')) {
        raced = true;
        w.fs.writeFile(VOID, 'concurrent');
      }
    };
    const d = await decide(w);
    w.fs.hook = null;
    expect([raced, d, w.fs.text(VOID)]).toEqual([
      true,
      { kind: 'void', cause: 'already_void' },
      'concurrent',
    ]);
  });

  it('伪造句柄(展开复制的 SealedRun)-> 拒,不写任何文件', async () => {
    const w = await realWorld();
    const run = await w.loadRun();
    const forged = { ...run } as SealedRun;
    const n = w.fs.n;
    const r = await settled(authorizeReferenceAfterRun(await inputOf(w, { run: forged })));
    expect(r.ok).toBe(false);
    expect(w.fs.n).toBe(n);
  });
});

describe('voidRunForUploadHit(M-RC-SCAN-VOID)', () => {
  it('写作废记录(hit);第二次 -> already_void;之后引用一律 already_void', async () => {
    const w = await realWorld();
    const i = await inputOf(w);
    const first = await settled(voidRunForUploadHit(i));
    const second = await settled(voidRunForUploadHit(i));
    expect([first.ok && first.value, second.ok && second.value, voidOf(w)]).toEqual([
      'written',
      'already_void',
      'hit',
    ]);
    expect(await decide(w)).toEqual({ kind: 'void', cause: 'already_void' });
  });
});
