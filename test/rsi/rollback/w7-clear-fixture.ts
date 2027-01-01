/**
 * `rsi auto clear` 缩减入口的测试夹具:真 HOME、真私有仓库(真 git)、真 home-fs / 锁。
 */
import {
  PersonalLifecycleRecordSchema,
  type PersonalLifecycleRecord,
} from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { personalRepoStore } from '../../../src/rsi/personal/candidate-repo.js';
import type { RepoRead } from '../../../src/rsi/personal/candidate-ports.js';
import { rsiAutoClear, type ClearDeps } from '../../../src/rsi/personal/clear.js';
import {
  commitPersonal,
  openPersonalRepo,
  readRecordedPersonalFiles,
} from '../../../src/rsi/personal/commit.js';
import {
  homeRevocationReader,
  homeRevocationWriter,
  homeTxnStore,
  v1PayloadSync,
} from '../../../src/rsi/personal/rollback-ports.js';
import {
  personalRepoRemoval,
  recordedOwnerFp,
  recordedShaReader,
} from '../../../src/rsi/personal/rollback-repo.js';
import { rec, ID } from '../personal/transition-fixture.js';
import { BOOT_OPTS, NOW, repoDeps, spec, withLock, type World } from '../personal/repo-helpers.js';

export const RULE = `rules/${ID}.md`;

/** 建仓并提交:候选的权威记录 + 原子文件 + 一份无关的 rules/base.md */
export async function setup(w: World, record: PersonalLifecycleRecord): Promise<void> {
  const r = await withLock(w, async (locks) => {
    const open = await openPersonalRepo(repoDeps(w), locks, BOOT_OPTS);
    if (open.kind !== 'ready') throw new Error('bootstrap');
    return commitPersonal(
      repoDeps(w),
      locks,
      spec('1', [
        { path: 'rules/base.md', content: 'base\n' },
        { path: RULE, content: 'candidate rule\n' },
        {
          path: `lifecycle/${ID}.json`,
          content: canonicalJson(PersonalLifecycleRecordSchema.parse(record)),
        },
      ]),
    );
  });
  if (r.status !== 'committed') throw new Error(`setup: ${JSON.stringify(r)}`);
}

export const shadowRec = (): PersonalLifecycleRecord => rec('shadow');
export const canaryRec = (): PersonalLifecycleRecord =>
  rec('canary', { deploy: { claude: 'injected', pi: 'none', codex: 'none' } });

export interface Run {
  report: Awaited<ReturnType<typeof rsiAutoClear>>;
  syncOrder: string[];
}

/** 持真 personal/lock 跑一次 clear;repo 依赖用 head.json 记录的 owner_repo_fp(缩减入口不依赖 `[rsi] repo`) */
export async function runClear(
  w: World,
  o: {
    phase: number;
    write: boolean;
    recorded?: boolean;
    onStep?: (s: string) => void;
    /** 当前配置现算的仓库指纹(缺省 = head.json 记录的,即缩减入口口径) */
    ownerRepoFp?: string;
  },
): Promise<Run> {
  return withLock(w, async (locks, handle) => {
    const fp = o.ownerRepoFp ?? (await recordedOwnerFp(w.h)) ?? w.ownerFp;
    const deps = repoDeps(w, { ownerRepoFp: fp });
    const syncOrder: string[] = [];
    const d: ClearDeps = {
      store: personalRepoStore(deps, locks),
      revocations: homeRevocationReader(w.h),
      locks,
      txns: homeTxnStore(w.h),
      revoker: homeRevocationWriter(w.h, () => handle.assertHeld()),
      repo: personalRepoRemoval(deps, locks),
      payload: v1PayloadSync(o.phase),
      now: () => NOW,
      phase: o.phase,
      syncLock: {
        withLock: async (fn) => {
          syncOrder.push('sync');
          return fn();
        },
      },
      ...(o.onStep !== undefined ? { onStep: o.onStep } : {}),
      ...(o.recorded === true
        ? {
            recordedSha: recordedShaReader(deps, locks),
            recordedRecords: async (): Promise<RepoRead<PersonalLifecycleRecord[]>> => {
              const r = await readRecordedPersonalFiles(deps, locks, ['lifecycle']);
              if (r.status !== 'ok') return { kind: 'invalid', why: r.status };
              return {
                kind: 'ok',
                head: r.head,
                value: r.files.map((f) =>
                  PersonalLifecycleRecordSchema.parse(JSON.parse(f.content)),
                ),
              };
            },
          }
        : {}),
    };
    return { report: await rsiAutoClear(d, { write: o.write }), syncOrder };
  });
}
