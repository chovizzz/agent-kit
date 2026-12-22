/**
 * 发布编排(§11.3 状态机),只依赖 `PublishTarget` 端口;具体后端由组装处注入,本文件不引任何后端实现。
 */
import { checkLinks } from '../render/check.js';
import { verifySnapshot } from '../source/snapshot.js';
import { KwError } from '../ports/errors.js';
import type { KwErrorCode } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { PublishTarget } from '../ports/remote.js';
import { canonicalJson } from '../util/hash.js';
import { checkRendered } from './checks.js';
import { afterCommitPoint, commitWithReread } from './commit.js';
import { isSafeId } from './layout.js';
import type { Pointer, PublishBudget, PublishOutcome, PublishRequest } from './types.js';
import { PostLinearizationError } from './types.js';

export type TargetPublisherDeps<D> = {
  /** 只用于读本机已封存快照。 */
  fs: FsPort;
  budget: PublishBudget;
  target: PublishTarget<D>;
};

export type TargetPublisher<D> = {
  publish(req: PublishRequest): Promise<PublishOutcome>;
  repair(): Promise<D>;
};

async function best(f: () => Promise<unknown>): Promise<void> {
  try {
    await f();
  } catch {
    /* 清理失败不掩盖原错误 */
  }
}

function codeOf(e: unknown): KwErrorCode {
  return e instanceof KwError ? e.code : 'E_INTERNAL';
}

export function createTargetPublisher<D>(d: TargetPublisherDeps<D>): TargetPublisher<D> {
  const { target } = d;

  async function repair(): Promise<D> {
    return (await target.repair()).diagnostics;
  }

  async function precheck(req: PublishRequest): Promise<void> {
    const rel = req.rendered.release;
    if (!isSafeId(rel.release_id))
      throw new KwError('E_RENDER_INCONSISTENT', { reason: 'release_id' });
    // ① 快照闸(T2.3 / T2.5:未封存 / 多文件 / 清单不符在发布入口同样被拒)
    const manifest = await verifySnapshot(req.snapshotDir, d.fs);
    if (manifest.snapshot_id !== rel.snapshot_id || manifest.generation !== rel.generation) {
      throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'release_vs_snapshot' });
    }
    // ② 否决发布:由 Publisher 自己调用 verdict(不信任调用方传入的结论)
    const v = await d.budget.verdict(req.buildId);
    if (!v.ok)
      throw new KwError('E_BUDGET_VETO', { violations: v.violations.map((x) => x.code).join(',') });
    // ③ 构建报告无「不完整」标记
    if (req.incomplete) throw new KwError('E_BUILD_INCOMPLETE');
    // ④ 渲染产物自洽
    checkRendered(req.rendered);
    // ⑤ 链接核对(对最终页面文本重新解析)
    const pages = new Map<string, string>();
    for (const f of req.rendered.files)
      if (f.path.endsWith('.md')) pages.set(f.path, new TextDecoder().decode(f.bytes));
    checkLinks(pages);
    // ⑥ storage 用途审批:local 豁免;其余后端的审批闸与开门表由后续子块给出,在那之前一律拒(不看注入的是什么目标)
    if (req.backend !== 'local')
      throw new KwError('E_BACKEND_UNAVAILABLE', { backend: req.backend });
    // ⑦ repair() 已完成(§11.5)
    await repair();
  }

  async function publish(req: PublishRequest): Promise<PublishOutcome> {
    const rel = req.rendered.release;
    const id = rel.release_id;
    const abort = async (e: unknown): Promise<PublishOutcome> => {
      const code = codeOf(e);
      await best(() =>
        d.budget.closeBuild(req.buildId, code === 'E_BUDGET_VETO' ? 'vetoed' : 'failed'),
      );
      return { kind: 'aborted', release_id: id, code };
    };
    // PRECHECK -> PREFIX_WRITTEN -> VERIFIED;暂存与隔离的清理归目标实现
    let proof;
    try {
      await precheck(req);
      await target.writePrefix(req.rendered);
      proof = await target.verify(id, rel);
    } catch (e) {
      return abort(e);
    }

    // COMMITTING
    let pointer: Pointer;
    try {
      const r = await commitWithReread(
        target.pointer,
        {
          v: 1,
          release_id: id,
          generation: rel.generation,
          revision: rel.revision,
          release_sha256: rel.release_sha256,
        },
        proof,
      );
      if (r.kind === 'stale') {
        await best(() => d.budget.closeBuild(req.buildId, 'failed'));
        return { kind: 'rejected_stale', release_id: id, code: 'E_STALE_REJECTED' };
      }
      // MUTATION-ANCHOR: M-PORT-UNKNOWN
      if (r.kind === 'unknown') return afterCommitPoint(id, r);
      if (r.kind === 'exhausted') throw new KwError('E_CAS_EXHAUSTED');
      pointer = r.pointer;
    } catch (e) {
      if (e instanceof PostLinearizationError) return afterCommitPoint(id, e.cause);
      return abort(e);
    }

    // COMMITTED:此后任何失败都是 committed_unconfirmed
    try {
      const back = (await target.pointer.read()).pointer;
      if (back === null || back.commit_seq < pointer.commit_seq) throw new Error('readback');
      if (back.commit_seq === pointer.commit_seq && canonicalJson(back) !== canonicalJson(pointer))
        throw new Error('readback');
      await d.budget.closeBuild(req.buildId, 'published');
    } catch (e) {
      return afterCommitPoint(id, e);
    }
    return { kind: 'committed', release_id: id, pointer };
  }

  return { publish, repair };
}
