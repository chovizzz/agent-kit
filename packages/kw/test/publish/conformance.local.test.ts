/** KW6 §20.2 `local` harness:被测实现即现行 local 目标 + 发布编排;注入靠包装端口与 FaultFs。 */
import { createLocalPublishTarget } from '../../src/publish/local-target.js';
import { createTargetPublisher } from '../../src/publish/orchestrate.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import type { PublishTarget } from '../../src/ports/remote.js';
import type { RepairReport } from '../../src/publish/types.js';
import { CrashError, FaultFs } from '../helpers/fault-fs.js';
import { STORE, currentText, journalRows, makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';
import { describePublishConformance } from './conformance.js';
import type { Bench, Proc, ProcOpts, Row } from './conformance.js';
import type { Point } from './conformance.frozen.js';

let seed: Promise<PubEnv> | undefined;
/** 快照只冻结一次,每个 bench 在深拷贝上跑。 */
async function seeded(): Promise<PubEnv> {
  seed ??= (async () => {
    const e = makePubEnv();
    for (let g = 1; g <= 6; g++) await e.snap(g);
    return e;
  })();
  return (await seed).fork();
}

function benchOf(e: PubEnv, onReach: (p: Point) => void): Bench {
  const dead = new Set<number>();
  const rel = (id: string): string => `${STORE}/releases/${id}`;

  function proc(o: ProcOpts): Proc {
    const f = new FaultFs(e.mem);
    const facts: string[] = [];
    const reached = new Set<Point>();
    let ran = false;
    const reach = async (p: Point): Promise<void> => {
      reached.add(p);
      // 只有注入动作真的执行了才记到账本:普通路过某个阶段不算覆盖
      if (o.crash?.point === p || (o.at?.point === p && !ran)) onReach(p);
      if (o.crash?.point === p) {
        dead.add(o.pid);
        f.dead = true;
        // 提交之后死掉:不向编排层抛错(那会伪装成「提交前失败」),后续读写自然全部失败
        if (p !== 'after_commit') throw new CrashError(-1);
      }
      if (o.at?.point === p && !ran) {
        ran = true;
        await o.at.run();
      }
    };

    let writes = 0;
    const midK = o.crash?.point === 'mid_upload' ? o.crash.k : o.at?.k;
    const isStagedWrite = (op: string, path: string): boolean =>
      op === 'write' && path.includes('/.tmp-') && !path.endsWith('.owner');
    f.before = async (op, path) => {
      if (!isStagedWrite(op, path) || ++writes !== (midK ?? 1)) return;
      if (o.crash?.point === 'mid_upload') {
        reached.add('mid_upload');
        onReach('mid_upload');
        dead.add(o.pid);
        f.crashAt(0);
      } else await reach('mid_upload');
    };

    const deps = e.proc({ fs: f, pid: o.pid, alive: (pid) => !dead.has(pid) }).deps;
    const inner = createLocalPublishTarget(deps);
    const target: PublishTarget<RepairReport> = {
      repair: () => inner.repair(),
      async writePrefix(release) {
        await reach('before_upload');
        await inner.writePrefix(release);
        await reach('after_upload');
      },
      async verify(id, expected) {
        await reach('before_verify');
        return inner.verify(id, expected);
      },
      pointer: {
        read: () => inner.pointer.read(),
        highWater: () => inner.pointer.highWater(),
        async commit(head, next, proof) {
          await reach('before_commit');
          const r = await inner.pointer.commit(head, next, proof);
          facts.push(r.fact);
          if (r.fact === 'applied') await reach('after_commit');
          return r;
        },
      },
    };
    const pub = createTargetPublisher({ fs: f, budget: e.budget, target });
    return {
      facts,
      reached,
      async publish(s) {
        const req = await e.req(s.gen, s.rev, {
          buildId: `b-${o.pid}-${s.id ?? `${s.gen}-${s.rev}`}`,
          ...(s.id === undefined ? {} : { id: s.id }),
          ...(s.salt === undefined ? {} : { salt: s.salt }),
        });
        e.budget.failClose = o.failClose === true;
        try {
          return await pub.publish(req);
        } finally {
          e.budget.failClose = false;
        }
      },
      async repair() {
        await pub.repair();
      },
    };
  }

  return {
    proc,
    reader: () =>
      createReleaseReader({
        fs: e.mem,
        root: STORE,
        clock: { now: () => new Date('2026-06-01T08:00:00Z') },
        host: 'h',
        pid: 900,
        newNonce: (() => {
          let n = 0;
          return () => `reader${n++}`;
        })(),
        timer: { every: () => () => undefined },
      }),
    raw: {
      pointer: () => currentText(e.mem),
      history: () =>
        (journalRows(e.mem) as unknown as Array<Row & { t: string }>)
          .filter((r) => r.t === 'done')
          .map((r) => ({
            release_id: r.release_id,
            generation: r.generation,
            revision: r.revision,
            release_sha256: r.release_sha256,
            commit_seq: r.commit_seq,
          })),
      files(id) {
        if (!e.mem.exists(rel(id))) return null;
        return Object.fromEntries(
          e.mem
            .walk(rel(id))
            .filter((p) => !p.endsWith('/'))
            .map((p) => [p, e.mem.readText(`${rel(id)}/${p}`)]),
        );
      },
      write(id, path, text) {
        const p = `${rel(id)}/${path}`;
        if (e.mem.exists(p)) e.mem.overwrite(p, text);
        else e.mem.writeFile(p, text);
      },
      remove: (id, path) => e.mem.removeTree(`${rel(id)}/${path}`),
      setPointer(text) {
        if (text === null) e.mem.removeTree(`${STORE}/current`);
        else e.mem.overwrite(`${STORE}/current`, text);
      },
      setHistory: (text) => e.mem.overwrite(`${STORE}/journal.jsonl`, text),
      staging: () => e.mem.list(STORE).filter((n) => n.startsWith('.tmp-')),
    },
  };
}

describePublishConformance({
  name: 'local',
  strategy: 'reread_retry',
  create: async (onReach) => benchOf(await seeded(), onReach),
});
