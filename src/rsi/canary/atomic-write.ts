/**
 * `.state/rsi/` 下 worker 持锁写的整文件(`canary.json`、`canary-admission.json`)的原子写:临时文件 `createExclusive`(0600)→ `rename`(提交点)。
 * 与 `services/fixed-write.ts` 同一写法,但锁由调用方以窄接口 `{ assertHeld }` 传入(每个写点之前复核:丢锁 → 抛错、不写)。
 * 读者(hint)要么看到旧文件、要么看到新文件,不会看到半截。
 */
import * as path from 'node:path';
import { RSI_FILE_MODE } from '../../contracts/rsi.js';
import type { IoContext } from '../../io/paths.js';
import { createExclusive, remove, rename } from '../../io/safe-fs.js';

export interface HeldLock {
  assertHeld(): Promise<void>;
}

/**
 * 提交前复核回调(D2 S1-b;W0-43 第 6 条):在临时文件**写完之后、rename 之前**调用(`assertHeld` 之后)。拒绝 = 抛 {@link PreRenameDenied}:临时文件被丢弃、目标文件不动;
 * 抛别的错误(含失锁)原样传播(失锁后不再删 tmp:锁已不是我们的,残留由下一个持锁写者在入口清掉)。窄类型:不含 round / 读口(由调用方闭包捕获)。
 * 每次调用交给回调一个**新建的票据**(tmp 写完之后才创建);复核回执须绑定它,更早签发的回执无法冒充本次提交的复核。
 */
export type PreRenameGuard = (ticket: object) => Promise<void>;

/** 提交前复核拒绝(带码);`writeRsiFileAtomic` 先删 tmp 再原样抛出(只有它;其它错误原样重抛、不删 tmp),汇点把它映射成各自的 refused / blocked 分支 */
export class PreRenameDenied extends Error {
  constructor(readonly code: string) {
    super(`pre_rename_denied: ${code}`);
  }
}

/**
 * `beforeRename` 缺省 = 无复核(只减影响写者 / 非增影响文件);**增影响汇点(`GROWTH_SINKS`)必须传入**(`d2b/sink-recheck-arch.test.ts` 的 AST 门钉住),
 * 传了但不是函数 = 在任何写之前抛错(fail-closed,不当成缺省)。
 */
export async function writeRsiFileAtomic(
  io: IoContext,
  rsiDir: string,
  name: string,
  text: string,
  held: readonly HeldLock[],
  beforeRename?: PreRenameGuard,
): Promise<void> {
  if (beforeRename !== undefined && typeof beforeRename !== 'function') {
    throw new TypeError('before_rename_not_a_function');
  }
  const dest = path.join(rsiDir, name);
  const tmp = `${dest}.tmp`;
  const assertAll = async (): Promise<void> => {
    for (const h of held) await h.assertHeld();
  };
  await assertAll();
  await remove(io, tmp); // 上次崩溃留下的临时文件
  await assertAll();
  await createExclusive(io, tmp, text, RSI_FILE_MODE);
  await assertAll();
  if (beforeRename !== undefined) {
    try {
      await beforeRename(Object.freeze({}));
    } catch (e) {
      // 只有复核**拒绝**(PreRenameDenied)才丢弃 tmp(删除前再复核一次锁,丢锁则不删);其它错误(含复核读口透传的个人 / rsi 失锁)原样重抛、不碰文件系统:
      // 锁已不是我们的或状态不明,残留 tmp 由下一个持锁写者入口清理
      if (e instanceof PreRenameDenied) {
        // 删除前再复核一次锁:失锁**原样上抛**(交轮次运行器,不降成业务拒绝;不删 tmp)
        await assertAll();
        try {
          await remove(io, tmp);
        } catch {
          /* 删不掉:残留 tmp 由下一个持锁写者入口清理,原拒绝优先 */
        }
      }
      throw e;
    }
    await assertAll();
  }
  await rename(io, tmp, dest); // 提交点
}

/** 删除整文件(同样先复核锁) */
export async function removeRsiFile(
  io: IoContext,
  rsiDir: string,
  name: string,
  held: readonly HeldLock[],
): Promise<void> {
  for (const h of held) await h.assertHeld();
  await remove(io, path.join(rsiDir, name));
}
