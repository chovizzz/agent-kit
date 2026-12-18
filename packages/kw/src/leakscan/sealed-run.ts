import { canonicalJson, sha256Hex } from '../util/hash.js';
import { verifyControlRoot, type ControlGuard } from './control.js';
import { isFsNotFound } from './errid.js';
import { readBounded, type SealFs } from './fsio.js';
import {
  FILES_MAX_BYTES,
  parseCanonical,
  RUN_ID_RE,
  SEAL_ID_RE,
  SMALL_RECORD_MAX,
  snapshotRootPath,
  validateFiles,
  validatePass,
  validateSeal,
  type FileRec,
  type FilesRecord,
  type RootRec,
} from './records.js';
import { leakFail, mapIo, toLeakFail, type ChannelId } from './types.js';

/**
 * 重启后由装载器核磁盘记录再签发句柄(`loadPass`),发布端只经 `openSealed` 取封存字节(CONTRACT §19.18)。
 * 没有 PASS 记录拿不到句柄:`SealedRun` 只能由本模块签发(模块私有令牌 + 登记表),实例与原型冻结,不带任何路径。
 * **信任边界**:同一 uid 能整套伪造控制目录内容(三份记录互相自洽、快照字节同步替换),不在本块防护范围。
 */
const MINT: object = Object.freeze({});

export type SealedInternals = {
  readonly fs: SealFs;
  readonly controlRoot: string;
  readonly sealDir: string;
  readonly pass_sha256: string;
  readonly files: FilesRecord;
  readonly index: ReadonlyMap<string, FileRec>;
  readonly roots: ReadonlyMap<ChannelId, RootRec>;
};
const REGISTRY = new WeakMap<object, SealedInternals>();

export class SealedRun {
  readonly run_id: string;
  readonly seal_id: string;
  readonly pass_sha256: string;
  constructor(
    mint: object,
    run_id: string,
    seal_id: string,
    pass_sha256: string,
    g: SealedInternals,
  ) {
    // MUTATION-ANCHOR: M-SEAL-HANDLE-ISSUED(句柄只由本模块签发:令牌不符即拒;伪造的对象在登记表里查不到)
    if (mint !== MINT) throw leakFail('pass_missing');
    this.run_id = run_id;
    this.seal_id = seal_id;
    this.pass_sha256 = pass_sha256;
    REGISTRY.set(this, g);
    Object.freeze(this);
  }
}
Object.freeze(SealedRun.prototype);

/** 登记表里的内部数据(只给 `reference.ts`;依赖闸钉住其使用者)。伪造 / 未签发的对象 -> `pass_missing`。 */
export function sealedInternals(run: unknown): SealedInternals {
  const g = typeof run === 'object' && run !== null ? REGISTRY.get(run) : undefined;
  if (g === undefined) throw leakFail('pass_missing');
  return g;
}

export type LoadPassInput = {
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly control_root: string;
  readonly run_id: string;
  readonly seal_id: string;
};

async function load(i: LoadPassInput): Promise<SealedRun> {
  const { fs, guard, uid, control_root: controlRoot, run_id, seal_id } = i;
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw leakFail('control_unsafe');
  if (typeof seal_id !== 'string' || !SEAL_ID_RE.test(seal_id)) throw leakFail('control_unsafe');
  await verifyControlRoot({ fs, guard, uid, toolRepoRoot: null }, controlRoot);
  const sealDir = `${controlRoot}/${run_id}.${seal_id}`;
  let st;
  try {
    st = await fs.lstat(sealDir);
  } catch (e) {
    throw isFsNotFound(e) ? leakFail('pass_missing') : mapIo(e, 'seal_io');
  }
  // MUTATION-ANCHOR: M-SEAL-LOAD-DIR-SAFE(封存目录存在但不安全 -> control_unsafe,不是 pass_missing)
  // 封存目录存在但不安全 -> control_unsafe(不是 pass_missing)
  if (st.kind !== 'dir' || (st.mode & 0o7777) !== 0o700 || st.uid !== uid)
    throw leakFail('control_unsafe');
  const passBytes = await readBounded(
    fs,
    `${sealDir}/pass.json`,
    SMALL_RECORD_MAX,
    'pass_invalid',
    'seal_io',
  );
  if (passBytes === null) throw leakFail('pass_missing'); // tmp 残留忽略
  const sealBytes = await readBounded(
    fs,
    `${sealDir}/seal.json`,
    SMALL_RECORD_MAX,
    'pass_invalid',
    'seal_io',
  );
  const filesBytes = await readBounded(
    fs,
    `${sealDir}/files.json`,
    FILES_MAX_BYTES,
    'pass_invalid',
    'seal_io',
  );
  if (sealBytes === null || filesBytes === null) throw leakFail('pass_invalid');
  const pass = validatePass(parseCanonical(passBytes), { run_id, seal_id });
  const seal = validateSeal(parseCanonical(sealBytes));
  const files = validateFiles(parseCanonical(filesBytes), { run_id, seal_id, sealDir });
  // MUTATION-ANCHOR: M-SEAL-LOAD-BIND(三份记录互相绑定:PASS 绑定 seal / files 的实际字节摘要,seal 绑定 files.manifest 摘要)
  if (
    pass.seal_sha256 !== sha256Hex(sealBytes) ||
    pass.files_sha256 !== sha256Hex(filesBytes) ||
    seal.surface_manifest_sha256 !== sha256Hex(canonicalJson(files.manifest))
  )
    throw leakFail('pass_invalid');
  const index = new Map<string, FileRec>();
  for (const f of files.files) index.set(`${f.channel_id}\0${f.rel}`, f);
  const roots = new Map<ChannelId, RootRec>(files.roots.map((r) => [r.channel_id, r]));
  const pass_sha256 = sha256Hex(passBytes);
  return new SealedRun(MINT, run_id, seal_id, pass_sha256, {
    fs,
    controlRoot,
    sealDir,
    pass_sha256,
    files,
    index,
    roots,
  });
}

/**
 * 从磁盘核出已提交的 PASS 并签发句柄。`pass.json` 不存在 -> `pass_missing`;三份记录任一不符(含「外层摘要全部重算自洽」的语义坏记录)-> `pass_invalid`。
 * 在线可读 ≠ 已断电耐久:`sealRun` 以 `seal_io` 失败后 `loadPass` 成功,只说明记录可见。
 */
export async function loadPass(input: LoadPassInput): Promise<SealedRun> {
  try {
    return await load(input);
  } catch (e) {
    throw toLeakFail(e);
  }
}

/** 已封存的文件清单(频道 + 相对名;不含路径)。 */
export function listSealedFiles(run: SealedRun): Array<{ channel_id: ChannelId; rel: string }> {
  const g = sealedInternals(run);
  return g.files.files
    .filter((f) => f.kind === 'file')
    .map((f) => ({ channel_id: f.channel_id, rel: f.rel }));
}

async function assertRealDir(fs: SealFs, path: string): Promise<void> {
  let st;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    throw isFsNotFound(e) ? leakFail('pass_invalid') : mapIo(e, 'seal_io');
  }
  if (st.kind !== 'dir') throw leakFail('pass_invalid');
}

async function open(run: unknown, channel_id: string, rel: string): Promise<Uint8Array> {
  const g = sealedInternals(run);
  if (typeof channel_id !== 'string' || typeof rel !== 'string') throw leakFail('not_sealed');
  const entry = g.index.get(`${channel_id}\0${rel}`);
  // 清单里没有该文件 / 是目录 / 只读面(清单里没有它)-> not_sealed
  if (entry === undefined || entry.kind !== 'file') throw leakFail('not_sealed');
  const root = g.roots.get(entry.channel_id) as RootRec;
  const rootPath = snapshotRootPath(g.sealDir, entry.channel_id, root.basename);
  rel = entry.rel; // 之后只用清单里已验证的值
  // 逐级核从封存目录到文件的每个目录都是真实目录(非链接)
  const dirs = [g.sealDir, `${g.sealDir}/snapshot`, `${g.sealDir}/snapshot/${entry.channel_id}`];
  let path = rootPath;
  if (root.shape === 'dir') {
    dirs.push(rootPath);
    const parts = rel.split('/');
    for (let k = 1; k < parts.length; k++) dirs.push(`${rootPath}/${parts.slice(0, k).join('/')}`);
    path = `${rootPath}/${rel}`;
  }
  // MUTATION-ANCHOR: M-SEAL-OPEN-DIRS(逐级核封存目录到文件的每个目录都是真实目录,链接一律 pass_invalid)
  for (const d of dirs) await assertRealDir(g.fs, d);
  // 打开一次、核身份与大小、有界读满、同 fd 复核未变、字节摘要与清单相等;返回的是读到的那份字节的副本
  const bytes = await readBounded(g.fs, path, entry.size, 'pass_invalid', 'seal_io');
  // MUTATION-ANCHOR: M-SEAL-OPEN-DIGEST(返回的字节必须与清单摘要相等;被替换 / 篡改的快照文件只会得到 pass_invalid)
  if (bytes === null || bytes.length !== entry.size || sha256Hex(bytes) !== entry.sha256)
    throw leakFail('pass_invalid');
  return new Uint8Array(bytes);
}

/**
 * 发布端取封存字节:只认本模块签发的句柄;返回**字节**,不返回路径,不重读。
 * PASS 之后活跃面的任何变化、`void.json` 都不影响它(不追溯已提交的 PASS);同字节的另一 inode 视为合格
 * (复核的是本次打开的对象,授权的是读到的字节)。
 */
export async function openSealed(
  run: SealedRun,
  channel_id: string,
  rel: string,
): Promise<Uint8Array> {
  try {
    return await open(run, channel_id, rel);
  } catch (e) {
    throw toLeakFail(e);
  }
}
