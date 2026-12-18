/**
 * 登记目录的读写底座(CONTRACT §19.23,S5.2b-3):`<registry_root>/<run_id>/{start.json,result.json,scan.json}`,每个文件**写一次**。
 * 登记根由注入的 `verifyRoot` 核验(规则在 `leakscan/registry-root.ts`,本目录不引扫描器实现);**每个公开入口开头都核一次**,不沿用旧结论。
 * 写盘只经 `publishOnce`(临时文件 -> link 不覆盖 -> fsyncDir);新建的 `<run_id>` 目录 0700,并同步登记根的目录项。
 */
import { randomBytes } from 'node:crypto';
import { publishOnce } from '../fs/publish-once.js';
import { readSmallFile, SmallFileError } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { RUN_ID_RE } from '../leakscan/records.js';
import { RECORD_MAX_BYTES, regErr, type RegistryReason } from './records.js';

export type RegistryDeps = {
  readonly fs: FsPort;
  readonly uid: number;
  /** 登记根(绝对路径;不进配置文件)。 */
  readonly root: string;
  /** 登记根核验器:通过 = 正常返回,任何抛出都当作拒绝。 */
  readonly verifyRoot: (root: string) => Promise<void>;
  /** 临时文件名随机部分(测试可注入)。 */
  readonly nonce?: () => string;
};

export type RecordName = 'start.json' | 'result.json' | 'scan.json';

export async function checkRoot(d: RegistryDeps): Promise<void> {
  try {
    await d.verifyRoot(d.root);
  } catch {
    throw regErr('root');
  }
}

export function checkRunId(run_id: unknown): asserts run_id is string {
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw regErr('input');
}

/** 把端口 / I/O 抛出的任何值收成 `E_REGISTRY{reason}`;本模块自己签发的原样放行。不带 cause、不带原消息。 */
export async function wrapIo<T>(reason: RegistryReason, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_REGISTRY') throw e;
    throw regErr(reason);
  }
}

export const runDirOf = (d: RegistryDeps, run_id: string): string => `${d.root}/${run_id}`;

/** 取 `<run_id>` 目录(不存在则建 0700);已存在的必须是本人名下、0700 的真实目录。末尾总是同步登记根的目录项。 */
export async function ensureRunDir(d: RegistryDeps, run_id: string): Promise<string> {
  const dir = runDirOf(d, run_id);
  try {
    await d.fs.lstat(dir);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw e;
    try {
      await d.fs.mkdir(dir, 0o700);
    } catch (e2) {
      if (!(e2 instanceof FsExistsError)) throw e2;
    }
  }
  const st = await d.fs.lstat(dir);
  if (st.kind !== 'dir' || (st.mode & 0o7777) !== 0o700 || st.uid !== d.uid) throw regErr('entry');
  // MUTATION-ANCHOR: M-ATTEMPTREG-FSYNC-ROOT(去掉登记根目录项同步 -> 断电回放里整个 run 目录丢失)
  await d.fs.fsyncDir(d.root);
  return dir;
}

/** 读一份记录的字节;不存在 -> null;符号链接 / 非常规文件 -> `entry`;超长 -> `record`。 */
export async function readRecordBytes(
  d: RegistryDeps,
  run_id: string,
  name: RecordName,
): Promise<Uint8Array | null> {
  try {
    return await readSmallFile(d.fs, `${runDirOf(d, run_id)}/${name}`, RECORD_MAX_BYTES);
  } catch (e) {
    if (e instanceof SmallFileError) throw regErr(e.reason === 'too_large' ? 'record' : 'entry');
    throw e;
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * 写一次发布:`created`(本次落盘并已同步目录)/ `same`(已有且逐字节相等;幂等,返回前再同步一次目录)/ 不等 -> `onConflict`。
 * 已存在的记录永不被覆盖、删除。
 */
export async function publishRecord(
  d: RegistryDeps,
  run_id: string,
  name: RecordName,
  bytes: Uint8Array,
  onConflict: RegistryReason,
): Promise<'created' | 'same'> {
  const dir = runDirOf(d, run_id);
  const nonce = (d.nonce ?? (() => randomBytes(8).toString('hex')))();
  const r = await publishOnce(d.fs, dir, name, bytes, nonce);
  if (r === 'created') return 'created';
  const got = await readRecordBytes(d, run_id, name);
  if (got === null || !sameBytes(got, bytes)) throw regErr(onConflict);
  // 已有的是别的(可能崩溃前)进程发布的:目录项未必已落盘,返回前补一次同步
  await d.fs.fsyncDir(dir);
  return 'same';
}
