import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFsWatchFactory } from '../../src/adapters/fs-watch.js';
import { createAttemptEnd } from '../../src/leakscan/attempt-end.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import type { CaptureSession, WorktreeWatchHandle } from '../../src/ports/capture.js';
import { settled } from '../helpers/settled.js';
import {
  dropCapWorld,
  makeCapWorld,
  portOf,
  reqOf,
  type CapWorld,
  type ChildMode,
} from './cap-env.js';
import { idsOf, reasonOf } from './seal-env.js';

/**
 * 真实采集 + 真实工作树见证(`fs.watch`)+ 真实 AttemptEnd:子进程在运行中写工作树 -> 不能取得 / 保持租约。
 * 这里只放「必须被拒」的用例:真实监视在刚创建的目录上可能报迟到的事件,安静路径的对照由注入的假监视覆盖(attempt-end.test.ts)。
 */
let w: CapWorld;
let seq = 0;
const T = 1_700_000_000;
beforeAll(() => {
  w = makeCapWorld();
});
afterAll(() => dropCapWorld(w));

const tracked = (): string => join(w.repo, 'tracked.txt');
function restoreRepo(): void {
  rmSync(join(w.repo, 'new.txt'), { force: true });
  writeFileSync(tracked(), 'tracked content\n');
}

async function run(mode: ChildMode['worktree'], probe?: () => boolean) {
  const id = `at-${(++seq).toString(36)}`;
  const watch: WorktreeWatchHandle = await createWorktreeWatch({
    fs: w.fs,
    factory: createFsWatchFactory(),
  }).start(w.repo);
  let session: CaptureSession;
  try {
    const r = await portOf(w, probe === undefined ? {} : { probe }).launch(
      reqOf(w, id, { worktree: mode }),
    );
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') throw new Error('launch did not succeed');
    session = r.session;
  } catch (e) {
    watch.close(); // 启动失败也不留监视句柄
    throw e;
  }
  const ae = createAttemptEnd({
    run_location: 'local',
    run_id: id,
    roots: {
      ...session.roots,
      data_dir: w.data,
      storage_root: w.store,
      external_out: w.out,
      tool_worktree: w.repo,
    },
    session,
    watch,
    ids: idsOf(500 + seq),
  });
  return { id, watch, session, ae };
}

describe('⑥ 工作树在运行中被写:租约不可取 / 不可保持', () => {
  it('子进程追加内容 -> hold 抛 attempt_not_ended(前后比较)', async () => {
    const { ae, watch, id } = await run({ dir: w.repo, mode: 'append' });
    try {
      expect(reasonOf(await settled(ae.port.hold(id)))).toBe('attempt_not_ended');
    } finally {
      watch.close();
      restoreRepo();
    }
  });

  it('子进程新增文件 -> hold 抛 attempt_not_ended', async () => {
    const { ae, watch, id } = await run({ dir: w.repo, mode: 'add' });
    try {
      expect(reasonOf(await settled(ae.port.hold(id)))).toBe('attempt_not_ended');
    } finally {
      watch.close();
      restoreRepo();
    }
  });

  it('子进程同长改写并恢复 mtime(前后比较看不见)-> hold 抛,或取得后 stillHeld 终将为 false(监视事件)', async () => {
    utimesSync(tracked(), T, T);
    const { ae, watch, id } = await run({ dir: w.repo, mode: 'rewrite', mtime: T });
    try {
      const r = await settled(ae.port.hold(id));
      if (!r.ok) {
        expect(reasonOf(r)).toBe('attempt_not_ended');
        return;
      }
      await vi.waitFor(async () => expect(await r.value.stillHeld()).toBe(false), {
        timeout: 15_000,
      });
    } finally {
      watch.close();
      restoreRepo();
    }
  });

  it('⑧ 会话的进程组探针说仍有成员 -> hold 抛(会话未结束不得签发)', async () => {
    const { ae, watch, id } = await run(undefined, () => true);
    try {
      expect(reasonOf(await settled(ae.port.hold(id)))).toBe('attempt_not_ended');
    } finally {
      watch.close();
      restoreRepo();
    }
  });
});
