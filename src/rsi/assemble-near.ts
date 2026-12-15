/**
 * D3d(W0-40第 10 条):否决批次 `near_fp` 来源的**唯一构造点** `makeNearSourceFor`。两处生产装配(`assemble-write.ts` 与 `assemble-personal.ts` 的 `legacyKeyedEffects` 调用点)
 * 都经它取 `near`(AST 门 `near_wired_both_assembly_points` 钉住「每个生产调用点都传 `near`、且来自本函数」)。
 *  - 能力 = `makeNearFpCapabilitySource({producer, fpKey})`:每次 `forVeto` 取一次快照;D3-nf(W0-50 占位)起 `NEAR_ALGO.frozen = true`,key / HEAD 原子文件就绪时 `ready{near}`,否则按原因 `deferred`(此前恒 `algo_unfrozen`);
 *  - `fp.key` 在每次 `forVeto` 内**现读一次**,只在该次调用期间存在于闭包里(调用结束清空),产生方用它算近似指纹;读不到 / 非 `ok` → 能力判定为 `key_unavailable`(`deferred`);
 *  - `headAtoms` = 私有仓库 HEAD 里候选原子文件(受限只读 git;`gitPath` 解析不到 = 未装配 → 读 `unreadable` → `deferred(head_unreadable)`,绝不当作「无文件」);
 *  - **生产调用不传 `algo`**(没有生产测试缝):`algo` 只给直接构造本工厂的测试用(演练「冻结后否决落地恢复」),两个生产装配点不传;
 * 本文件是装配层(与 `assemble-write.ts` 同级),不含业务逻辑。
 */
import type { IoContext } from '../io/paths.js';
import { makeHeadAtomReader } from './personal/facts/head-atom-reader.js';
import { makeFpKeyPort } from './personal/fp/fp-key.js';
import type { FpKeyPort, FpKeyRead, NearAlgo, NearFpProducer } from './personal/fp/fp-ports.js';
import { makeNearFpProducer } from './personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from './personal/fp/near-capability.js';
import { makeNearFpSource } from './personal/fp/near-source.js';
import type { NearFpSource } from './personal/near-port.js';
import { makeGitReadonly, type GitSpawn } from './personal/read/git-readonly.js';
import { makeHomeReadPort } from './personal/read/home-reads.js';
import { unwiredRecordedRead, type RecordedReadPort } from './personal/read/recorded-port.js';

export interface NearSourceDeps {
  readonly io: IoContext;
  /** 已 realpath 的 HOME */
  readonly home: string;
  /** 私有仓库的 git 目录(绝对) */
  readonly gitDir: string;
  /** git 可执行文件的绝对路径(调用时才解析;`null` = 未装配) */
  readonly gitPath: () => Promise<string | null>;
  readonly gitSpawn: GitSpawn;
  /** 仅测试直接构造本工厂时用:演练冻结后的行为;**生产装配点不传** */
  readonly algo?: NearAlgo;
  /** 仅测试:替换 `fp.key` 端口 */
  readonly fpKey?: FpKeyPort;
}

/** 惰性 `recorded`:第一次调用时才解析 git 路径;解析不到 = `unwiredRecordedRead`(读恒 unreadable,不假装成功) */
export function lazyRecordedOf(
  d: Pick<NearSourceDeps, 'gitPath' | 'gitSpawn' | 'gitDir'>,
): RecordedReadPort {
  let port: Promise<RecordedReadPort> | undefined;
  const get = (): Promise<RecordedReadPort> =>
    (port ??= (async () => {
      const g = await d.gitPath();
      return g === null
        ? unwiredRecordedRead
        : makeGitReadonly({ gitPath: g, gitDir: d.gitDir, spawn: d.gitSpawn });
    })());
  return {
    readCommit: async (o) => (await get()).readCommit(o),
    listTree: async (o) => (await get()).listTree(o),
    readBlob: async (o) => (await get()).readBlob(o),
  };
}

export function makeNearSourceFor(d: NearSourceDeps): NearFpSource {
  const fpKey = d.fpKey ?? makeFpKeyPort({ io: d.io });
  const headAtoms = makeHeadAtomReader({
    home: makeHomeReadPort(d.home),
    recorded: lazyRecordedOf(d),
  });
  // 每次 `forVeto` 恰读一次 `fp.key`:能力快照与产生方用的 key 绑定在同一次读(不会出现「快照 ready、哈希用另一份 key」的 TOCTOU);
  // 每次调用各建一套闭包(调用结束即丢,key 不跨调用、并发调用互不串)。
  return {
    async forVeto(rec) {
      let read: { ok: true; value: FpKeyRead } | { ok: false };
      try {
        read = { ok: true, value: await fpKey.read() };
      } catch {
        read = { ok: false };
      }
      let key: Uint8Array | null = read.ok && read.value.kind === 'ok' ? read.value.key : null;
      const bound: FpKeyPort = {
        // 回放同一次读的结果(读抛错 → 再抛 → 能力 key_read_failed)
        read: async () => {
          if (!read.ok) throw new Error('near key read failed');
          return read.value;
        },
        ensure: (h) => fpKey.ensure(h),
      };
      const producer: NearFpProducer = {
        compute(text: string): readonly string[] {
          if (key === null) throw new Error('near producer: key not loaded');
          return makeNearFpProducer(key).compute(text);
        },
      };
      const capability = makeNearFpCapabilitySource({
        producer,
        fpKey: bound,
        ...(d.algo !== undefined ? { algo: d.algo } : {}),
      });
      try {
        return await makeNearFpSource({ capability, producer, headAtoms }).forVeto(rec);
      } finally {
        key = null;
      }
    },
  };
}
