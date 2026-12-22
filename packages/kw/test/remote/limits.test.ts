/**
 * KW6 6a2 I8(§20.1):远端版本与历史的大小上限,由公共编排在任何上传之前核(内存假件不做这道检查)。
 * 每个上限测 N-1 / N / N+1;超限 -> E_BACKEND_CAPABILITY(历史 `history_full`,其余 `too_large`),零上传。
 */
import { describe, expect, it } from 'vitest';
import type { Anchor } from '../../src/ports/release.js';
import type { HeadView, RemoteBackend } from '../../src/ports/remote.js';
import { KwError, exitCodeOf } from '../../src/ports/errors.js';
import { outcome } from '../helpers/outcome.js';
import { REMOTE_LIMITS, checkHistoryRoom, checkReleaseSize } from '../../src/remote/resolve.js';
import { baseOf, remoteEnv } from '../helpers/remote-env.js';
import type { MemDiag } from '../helpers/remote-mem.js';

const MiB = 1024 * 1024;
const sized = (...ns: number[]) => ns.map((n) => ({ bytes: { length: n } }));
const many = (count: number, each = 1) =>
  Array.from({ length: count }, () => ({ bytes: { length: each } }));
const codeOf = (f: () => void): unknown => {
  try {
    f();
    return 'ok';
  } catch (e) {
    return e instanceof KwError ? { code: e.code, detail: e.detail } : String(e);
  }
};
const tooLarge = (limit: string) => ({
  code: 'E_BACKEND_CAPABILITY',
  detail: { reason: 'too_large', limit },
});
const sha = (n: number): string => n.toString(16).padStart(64, '0');
const anc = (g: number): Anchor => ({
  release_id: `r-g${g}-v0`,
  generation: g,
  revision: 0,
  release_sha256: sha(g + 1),
});
const viewOf = (n: number): HeadView => {
  const history = Array.from({ length: n }, (_, i) => anc(i + 1));
  const last = history.at(-1);
  return { pointer: last === undefined ? null : { v: 1, ...last, commit_seq: n }, history };
};
/** 远端已有 n 条历史(结构合法);返回末项作基版。 */
function seed(mem: ReturnType<typeof remoteEnv>['mem'], n: number): Anchor | null {
  const v = viewOf(n);
  mem.setDoc({ v: 1, pointer: v.pointer, history: v.history });
  mem.initialized = true;
  return v.history.at(-1) ?? null;
}

describe('I8 纯判定:N-1 / N / N+1', () => {
  it('常量即契约值', () => {
    expect(REMOTE_LIMITS).toEqual({
      fileBytes: 16 * MiB,
      releaseFiles: 20000,
      releaseBytes: 512 * MiB,
      history: 1000,
    });
    expect(Object.isFrozen(REMOTE_LIMITS)).toBe(true);
    expect(exitCodeOf('E_BACKEND_CAPABILITY')).toBe(3);
  });
  it('M-RS-I8-FILE-BYTES:单文件 16 MiB', () => {
    expect(codeOf(() => checkReleaseSize(sized(16 * MiB - 1)))).toBe('ok');
    expect(codeOf(() => checkReleaseSize(sized(16 * MiB)))).toBe('ok');
    expect(codeOf(() => checkReleaseSize(sized(16 * MiB + 1)))).toEqual(tooLarge('file_bytes'));
    expect(codeOf(() => checkReleaseSize(sized(-1)))).toEqual(tooLarge('file_bytes'));
  });
  it('M-RS-I8-FILES:单版本 20000 个文件', () => {
    expect(codeOf(() => checkReleaseSize(many(19999)))).toBe('ok');
    expect(codeOf(() => checkReleaseSize(many(20000)))).toBe('ok');
    expect(codeOf(() => checkReleaseSize(many(20001)))).toEqual(tooLarge('files'));
  });
  it('M-RS-I8-RELEASE-BYTES:单版本合计 512 MiB(每个文件都不超单文件上限)', () => {
    const full = many(32, 16 * MiB);
    expect(codeOf(() => checkReleaseSize([...many(31, 16 * MiB), ...sized(16 * MiB - 1)]))).toBe(
      'ok',
    );
    expect(codeOf(() => checkReleaseSize(full))).toBe('ok');
    expect(codeOf(() => checkReleaseSize([...full, ...sized(1)]))).toEqual(
      tooLarge('release_bytes'),
    );
  });
  it('M-RS-I8-HISTORY:已有 999 条可再提交(第 1000 次);已有 1000 条 -> history_full', () => {
    expect(codeOf(() => checkHistoryRoom(viewOf(998)))).toBe('ok');
    expect(codeOf(() => checkHistoryRoom(viewOf(999)))).toBe('ok');
    for (const n of [1000, 1001])
      expect(codeOf(() => checkHistoryRoom(viewOf(n)))).toEqual({
        code: 'E_BACKEND_CAPABILITY',
        detail: { reason: 'history_full' },
      });
  });
});

describe('I8 在公共编排里:上传之前拒,假件不替它做', () => {
  it('M-RS-I8-BEFORE-UPLOAD:单文件 16 MiB + 1 -> too_large,零远端调用;恰 16 MiB 正常提交', async () => {
    const r = remoteEnv();
    const over = await r
      .publisher()
      .publish(await r.req(1, 0, null, { extra: { 'big.txt': 'a'.repeat(16 * MiB + 1) } }));
    expect(over).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
    expect(r.mem.calls).toEqual([]);
    expect(r.mem.objects.size).toBe(0);
    expect(r.e.budget.closed.map((c) => c.outcome)).toEqual(['failed']);

    const at = await r
      .publisher()
      .publish(await r.req(2, 0, null, { extra: { 'big.txt': 'a'.repeat(16 * MiB) } }));
    expect(at.kind).toBe('committed');
    expect(r.mem.objects.get('r-g2-v0/big.txt')?.length).toBe(16 * MiB);
  });

  it('M-RS-I8-HISTORY-ADMIT:远端已有 1000 条 -> history_full,零上传;999 条可提交第 1000 次', async () => {
    const full = remoteEnv();
    const base = seed(full.mem, 1000);
    const out = await full.publisher().publish(await full.req(1001, 0, base));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
    expect(full.mem.calls).not.toContain('writePrefix');
    expect(full.mem.calls).not.toContain('put');
    expect(full.mem.calls).not.toContain('commit');
    expect(full.mem.objects.size).toBe(0);

    const room = remoteEnv();
    const b2 = seed(room.mem, 999);
    expect((await room.publisher().publish(await room.req(1000, 0, b2))).kind).toBe('committed');
    expect(room.mem.view().history.length).toBe(1000);
    // 第 1001 次:准入即拒
    const next = await room.publisher().publish(await room.req(1001, 0, baseOf(room.mem)));
    expect(next).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
  });

  it('M-RS-I8-HISTORY-COMMIT:准入读到未满、提交前读到已满 -> history_full,不发条件写', async () => {
    const r = remoteEnv();
    const base = seed(r.mem, 1000);
    const b = r.mem.backend();
    // 准入走 source.readHead:让它看到 999 条(模拟准入之后才被写满);提交处读 pointer 看到真实的 1000 条
    const stale: RemoteBackend<MemDiag> = {
      ...b,
      source: { ...b.source, readHead: async () => viewOf(999) },
    };
    const out = await r.publisher(stale).publish(await r.req(1001, 0, base));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
    expect(r.mem.calls).not.toContain('commit');
    expect(r.mem.view().history.length).toBe(1000);
  });

  it('M-RS-I8-HISTORY-PREPARE:构建准备在镜像同步之后、分配之前拒 history_full', async () => {
    const r = remoteEnv();
    const b = r.mem.backend();
    let reads = 0;
    // 第一次读头属于镜像同步(远端为空);之后的读头看到已满
    const filling: RemoteBackend<MemDiag> = {
      ...b,
      source: {
        ...b.source,
        readHead: async () => (reads++ === 0 ? b.source.readHead() : viewOf(1000)),
      },
    };
    expect(await outcome(r.hooks(filling).prepare(null))).toEqual({
      ok: false,
      code: 'E_BACKEND_CAPABILITY',
      reason: 'history_full',
    });
    expect(reads).toBe(2);
    // 未满:正常通过
    const ok = remoteEnv();
    await expect(ok.hooks().prepare(null)).resolves.toBeUndefined();
  });
});
