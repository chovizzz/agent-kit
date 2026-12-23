/**
 * KW6 §20.5 ssh 帧协议(`proto: 1`,开工前冻结;任何改动升 `proto`)。纯模块:帧编解码、操作表(封闭判别联合)、
 * 合法次序表、分段,发布产物路径文法(I4)复用 `publish/release-path.ts`;零 IO。
 * 本机客户端(`ssh-transport.ts`)与远端助手(`server.ts`)共用这一份。
 *
 * 帧 = 4 字节大端头长 + JSON 头(≤ 64 KiB,对象,必带 `blen`)+ 二进制体(`blen` 字节,≤ 1 MiB)。
 *  - 请求头:`{op, id, blen, ...字段}`;`id` 是本会话严格递增的正整数;一次只有一个在途请求。
 *  - 应答头:`{t:'ok', id, parts, ...字段}` / `{t:'err', id, code, reason?}`;`parts > 0` 时其后紧跟 `parts` 个
 *    `{t:'part', id, seq, last, sha256?}` 分段帧,`seq` 从 0 连续,末段带整段载荷的摘要。
 *  - 违反本表(未知操作或字段、超长、乱序、重复提交)→ 远端回一帧 `{t:'fatal', reason}` 后断开并清本会话暂存。
 */
import { EXIT_CODE_OF, KwError } from '../ports/errors.js';
import type { KwErrorCode } from '../ports/errors.js';
import { isSafeId } from '../publish/layout.js';
import { isReleasePath } from '../publish/release-path.js';
import { sha256Hex } from '../util/hash.js';

/**
 * 帧协议版本。1 = 6a3 冻结版;2 = 6r2(§20.17):`init_read` 应答增 `revoked`,增四个撤销清除操作(`purge_*`)。
 * 与 `owner` 记录里的 `proto`(I9 记录形状版本,恒为 1)无关。
 */
export const PROTO = 2;
/**
 * 远端助手的安全清除能力版本(§20.19 第 1 条):`hello` 应答只增字段 `purge_cap`,不升 `PROTO`(帧形状与操作表不变)。
 * 1 = 6r4:清除的写、删、列举在锁内核目录对象身份,删除核 `owner`、撤销记录与本会话绑定的项目三者一致。
 * 本机发 `purge_revoke` / `purge_delete` 之前要求应答里恰为此值;缺失或不认识 -> 拒(`ssh-purge.ts`)。
 */
export const PURGE_CAP = 1;
export const MAX_HEADER = 64 * 1024;
export const MAX_BODY = 1024 * 1024;
/** 单操作超时(客户端与远端各自执行)。 */
export const OP_TIMEOUT_MS = 60_000;
/** 会话空闲上限(远端):超时即退出,不留进程。 */
export const IDLE_TIMEOUT_MS = 600_000;

/** I8 上限(与 `remote/resolve.ts` 的 `REMOTE_LIMITS` 同值;远端接收独立执行)。 */
export const WIRE_LIMITS = Object.freeze({
  fileBytes: 16 * 1024 * 1024,
  releaseFiles: 20000,
  releaseBytes: 512 * 1024 * 1024,
  /** 单个应答载荷上限(按操作再细分,见 `PAYLOAD_CAP`)。 */
  recordBytes: 64 * 1024,
});

/** 协议违例:`reason` 是固定枚举词(不回显输入)。 */
export class ProtoViolation extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ProtoViolation';
  }
}

const violation = (reason: string): ProtoViolation => new ProtoViolation(reason);
const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const SHA = /^[0-9a-f]{64}$/;
const COND_ID = /^c[1-9][0-9]{0,8}$/;
const ALLOC_COND_ID = /^a[1-9][0-9]{0,8}$/;
const PROOF_ID = /^p[1-9][0-9]{0,8}$/;
const REASON = /^[a-z][a-z0-9_]{0,47}$/;

// ---------------------------------------------------------------------------------------------
// 帧编解码
// ---------------------------------------------------------------------------------------------

export type Frame = { readonly header: Record<string, unknown>; readonly body: Uint8Array };

/** 编一帧。头超 64 KiB 或体超 1 MiB 是调用方的编程错误(`E_INTERNAL`)。 */
export function encodeFrame(header: Record<string, unknown>, body?: Uint8Array): Uint8Array {
  const b = body ?? new Uint8Array(0);
  if (b.length > MAX_BODY) throw new KwError('E_INTERNAL', { reason: 'frame_body' });
  const h = new TextEncoder().encode(JSON.stringify({ ...header, blen: b.length }));
  if (h.length === 0 || h.length > MAX_HEADER)
    throw new KwError('E_INTERNAL', { reason: 'frame_header' });
  const out = new Uint8Array(4 + h.length + b.length);
  new DataView(out.buffer).setUint32(0, h.length, false);
  out.set(h, 4);
  out.set(b, 4 + h.length);
  return out;
}

/**
 * 流式解帧:`push` 收字节,返回其中完整的帧。头长为 0 或超 64 KiB、头不是合法 UTF-8 JSON 对象、`blen` 缺失 / 非整数 /
 * 超 1 MiB → `ProtoViolation`(调用方断开)。未完成的尾部留在缓冲里,最多一帧大小。
 */
export class FrameDecoder {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const out: Frame[] = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const hlen = new DataView(this.buf.buffer, this.buf.byteOffset, 4).getUint32(0, false);
      // MUTATION-ANCHOR: M-SSH-FRAME-STRICT
      if (hlen === 0 || hlen > MAX_HEADER) throw violation('header_length');
      if (this.buf.length < 4 + hlen) break;
      let header: unknown;
      try {
        header = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(this.buf.subarray(4, 4 + hlen)),
        );
      } catch {
        throw violation('header_json');
      }
      if (typeof header !== 'object' || header === null || Array.isArray(header))
        throw violation('header_shape');
      const blen = (header as Record<string, unknown>)['blen'];
      if (!isNat(blen) || blen > MAX_BODY) throw violation('body_length');
      if (this.buf.length < 4 + hlen + blen) break;
      const body = this.buf.slice(4 + hlen, 4 + hlen + blen);
      out.push({ header: header as Record<string, unknown>, body });
      this.buf = this.buf.slice(4 + hlen + blen);
    }
    return out;
  }

  /** 缓冲里是否还有未完成的帧(断开时用于判断「半帧」)。 */
  get pending(): number {
    return this.buf.length;
  }
}

const SSH_DIR = /^\/[A-Za-z0-9._/-]*$/;

/**
 * 远端目录 `dir` 的文法(本机配置校验与远端握手同一规则):绝对路径、字符集 `[A-Za-z0-9._/-]`、无 `//`、
 * 无 `.` / `..` 段、不是根、无尾斜杠。
 */
export function isRemoteDirShape(dir: unknown): dir is string {
  if (typeof dir !== 'string' || dir.length > 4096) return false;
  if (!SSH_DIR.test(dir) || dir === '/' || dir.includes('//') || dir.endsWith('/')) return false;
  return dir
    .split('/')
    .slice(1)
    .every((s) => s !== '.' && s !== '..');
}

// ---------------------------------------------------------------------------------------------
// 发布产物路径文法(I4;上传、远端接收共用,规则本体在 publish/release-path.ts)
// ---------------------------------------------------------------------------------------------

/**
 * I4:版本前缀下允许的对象路径。文法只有一份(`publish/release-path.ts`,对象后端与 `pull` 落盘共用);
 * 这里只把线上收到的未知值收窄成字符串后交给它。
 */
export function isReleaseObjectPath(p: unknown): p is string {
  // MUTATION-ANCHOR: M-RS-PATH-GRAMMAR
  return typeof p === 'string' && isReleasePath(p);
}

/**
 * 一组上传路径的整体规则(I4):每个过文法;不得重复;折叠大小写后不得冲突。不合 → `E_RENDER_INCONSISTENT`。
 */
export function assertUploadPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const p of paths) {
    if (!isReleaseObjectPath(p)) throw new KwError('E_RENDER_INCONSISTENT', { reason: 'path' });
    const folded = p.toLowerCase();
    if (seen.has(folded)) throw new KwError('E_RENDER_INCONSISTENT', { reason: 'path_dup' });
    seen.add(folded);
  }
}

// ---------------------------------------------------------------------------------------------
// 操作表(请求,封闭判别联合)
// ---------------------------------------------------------------------------------------------

export type PointerWire = {
  v: 1;
  release_id: string;
  generation: number;
  revision: number;
  release_sha256: string;
  commit_seq: number;
};

export type SetupRecord = 'owner' | 'alloc' | 'ready';

export type Request =
  | { op: 'hello'; id: number; proto: number; dir: string }
  | { op: 'init_read'; id: number }
  | { op: 'head_read'; id: number }
  | { op: 'high_water'; id: number }
  | { op: 'alloc_read'; id: number }
  | { op: 'alloc_write'; id: number; cond: string; body: Uint8Array }
  | { op: 'get'; id: number; release_id: string; path: string }
  | { op: 'list'; id: number; release_id: string }
  | { op: 'repair'; id: number }
  | { op: 'stage_begin'; id: number; release_id: string; files: number; bytes: number }
  | {
      op: 'stage_part';
      id: number;
      path: string;
      seq: number;
      last: boolean;
      sha256?: string;
      body: Uint8Array;
    }
  | { op: 'prefix_write'; id: number }
  | { op: 'verify'; id: number; release_id: string; release_sha256: string }
  | { op: 'commit'; id: number; cond: string; proof: string; next: PointerWire }
  | { op: 'setup_mkdir'; id: number }
  | { op: 'setup_put'; id: number; name: SetupRecord; body: Uint8Array }
  | { op: 'purge_records'; id: number }
  | { op: 'purge_revoke'; id: number; body: Uint8Array }
  | { op: 'purge_delete'; id: number }
  | { op: 'purge_list'; id: number };

export type OpName = Request['op'];

type Field = (v: unknown) => boolean;
const str =
  (re: RegExp): Field =>
  (v) =>
    typeof v === 'string' && re.test(v);
const releaseId: Field = (v) => typeof v === 'string' && isSafeId(v);
const nat: Field = isNat;
const bool: Field = (v) => typeof v === 'boolean';
const sha: Field = str(SHA);

function pointerWire(v: unknown): v is PointerWire {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).sort().join(',') ===
      'commit_seq,generation,release_id,release_sha256,revision,v' &&
    o['v'] === 1 &&
    releaseId(o['release_id']) &&
    isNat(o['generation']) &&
    isNat(o['revision']) &&
    sha(o['release_sha256']) &&
    isNat(o['commit_seq']) &&
    (o['commit_seq'] as number) >= 1
  );
}

/** 每个操作:必填字段(运行时校验器)、可选字段、体的上限(0 = 不得带体)。 */
type OpSpec = {
  required: Record<string, Field>;
  optional?: Record<string, Field>;
  maxBody: number;
};

export const OPS: Readonly<Record<OpName, OpSpec>> = {
  hello: {
    required: { proto: nat, dir: (v) => typeof v === 'string' && v.length <= 4096 },
    maxBody: 0,
  },
  init_read: { required: {}, maxBody: 0 },
  head_read: { required: {}, maxBody: 0 },
  high_water: { required: {}, maxBody: 0 },
  alloc_read: { required: {}, maxBody: 0 },
  alloc_write: { required: { cond: str(ALLOC_COND_ID) }, maxBody: WIRE_LIMITS.recordBytes },
  get: { required: { release_id: releaseId, path: isReleaseObjectPath }, maxBody: 0 },
  list: { required: { release_id: releaseId }, maxBody: 0 },
  repair: { required: {}, maxBody: 0 },
  stage_begin: {
    required: {
      release_id: releaseId,
      files: (v) => isNat(v) && v >= 1 && v <= WIRE_LIMITS.releaseFiles,
      bytes: (v) => isNat(v) && v <= WIRE_LIMITS.releaseBytes,
    },
    maxBody: 0,
  },
  stage_part: {
    required: { path: isReleaseObjectPath, seq: nat, last: bool },
    optional: { sha256: sha },
    maxBody: MAX_BODY,
  },
  prefix_write: { required: {}, maxBody: 0 },
  verify: { required: { release_id: releaseId, release_sha256: sha }, maxBody: 0 },
  commit: {
    required: { cond: str(COND_ID), proof: str(PROOF_ID), next: pointerWire },
    maxBody: 0,
  },
  setup_mkdir: { required: {}, maxBody: 0 },
  setup_put: {
    required: { name: (v) => v === 'owner' || v === 'alloc' || v === 'ready' },
    maxBody: 4096,
  },
  purge_records: { required: {}, maxBody: 0 },
  purge_revoke: { required: {}, maxBody: 4096 },
  purge_delete: { required: {}, maxBody: 0 },
  purge_list: { required: {}, maxBody: 0 },
};

export const OP_NAMES = Object.keys(OPS) as OpName[];

/**
 * 请求帧 → 校验过的请求(远端唯一入口;校验通过后只用这一份)。未知操作、缺字段、多字段、字段不合、体超限 → `ProtoViolation`。
 */
export function parseRequest(f: Frame): Request {
  const h = f.header;
  const op = h['op'];
  if (typeof op !== 'string' || !Object.hasOwn(OPS, op)) throw violation('unknown_op');
  const spec = OPS[op as OpName];
  const allowed = new Set(['op', 'id', 'blen', ...Object.keys(spec.required)]);
  for (const k of Object.keys(spec.optional ?? {})) allowed.add(k);
  for (const k of Object.keys(h)) if (!allowed.has(k)) throw violation('unknown_field');
  const id = h['id'];
  if (!isNat(id) || id < 1) throw violation('bad_field');
  for (const [k, ok] of Object.entries(spec.required))
    if (!Object.hasOwn(h, k) || !ok(h[k])) throw violation('bad_field');
  for (const [k, ok] of Object.entries(spec.optional ?? {}))
    if (Object.hasOwn(h, k) && !ok(h[k])) throw violation('bad_field');
  if (f.body.length > spec.maxBody) throw violation('body_length');
  if (op === 'stage_part') {
    // 末段必须带摘要,非末段不得带
    if ((h['last'] === true) !== Object.hasOwn(h, 'sha256')) throw violation('bad_field');
  }
  const out: Record<string, unknown> = { op, id };
  for (const k of Object.keys(spec.required)) out[k] = h[k];
  for (const k of Object.keys(spec.optional ?? {})) if (Object.hasOwn(h, k)) out[k] = h[k];
  if (spec.maxBody > 0) out['body'] = f.body;
  return out as Request;
}

// ---------------------------------------------------------------------------------------------
// 合法次序表(握手 → 读 / 分配 / 暂存 → 写 → 落前缀 → 核验 → 提交)
// ---------------------------------------------------------------------------------------------

export type SessionState =
  'init' | 'absent' | 'open' | 'staging' | 'staged' | 'written' | 'verified';

const READS: readonly OpName[] = ['init_read', 'head_read', 'high_water', 'get', 'list'];
/** 撤销清除(§20.13 第 8 条):只在 `open` 下合法,不与发布的暂存 / 核验交错。 */
const PURGE: readonly OpName[] = ['purge_records', 'purge_revoke', 'purge_delete', 'purge_list'];

/**
 * 每个状态下允许的操作。表外的(状态, 操作)一律违例。结果状态由远端按应答决定:
 *  - `hello` → `open`(目录在)或 `absent`(目录缺,只许 `setup_mkdir`);
 *  - `stage_begin` → `staging`;最后一个文件的末段 → `staged`;
 *  - `prefix_write` → `written`;`verify` → `verified`;这三步出错应答后回 `open`(暂存清空);
 *  - `verified` 下 `commit` 可原样重发(§20.7 同一 expect / next);内容不同的第二次提交 = 重复提交,违例。
 */
export const ORDER: Readonly<Record<SessionState, readonly OpName[]>> = {
  init: ['hello'],
  absent: ['setup_mkdir'],
  open: [...READS, 'alloc_read', 'alloc_write', 'repair', 'setup_put', 'stage_begin', ...PURGE],
  staging: ['stage_part'],
  staged: ['prefix_write'],
  written: ['verify'],
  verified: [...READS, 'commit', 'stage_begin'],
};

/** (状态, 操作)是否合法。 */
export function allowedIn(state: SessionState, op: OpName): boolean {
  // MUTATION-ANCHOR: M-SSH-FRAME-ORDER
  return ORDER[state].includes(op);
}

// ---------------------------------------------------------------------------------------------
// 应答
// ---------------------------------------------------------------------------------------------

/** 各操作应答载荷的上限(客户端收段时执行)。 */
export const PAYLOAD_CAP: Readonly<Record<OpName, number>> = {
  hello: 0,
  init_read: WIRE_LIMITS.recordBytes,
  head_read: 2 * 1024 * 1024,
  high_water: 0,
  alloc_read: WIRE_LIMITS.recordBytes,
  alloc_write: 0,
  get: WIRE_LIMITS.fileBytes,
  list: 8 * 1024 * 1024,
  repair: 1024 * 1024,
  stage_begin: 0,
  stage_part: 0,
  prefix_write: 0,
  verify: 0,
  commit: 0,
  setup_mkdir: 0,
  setup_put: 0,
  purge_records: 3 * WIRE_LIMITS.recordBytes,
  purge_revoke: 0,
  purge_delete: 0,
  purge_list: 0,
};

/** 载荷按 1 MiB 切段(至少 0 段:空载荷不发段)。 */
export function splitPayload(payload: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < payload.length; off += MAX_BODY)
    out.push(payload.subarray(off, Math.min(payload.length, off + MAX_BODY)));
  return out;
}

/** 一组分段帧的头(末段带整段摘要)。 */
export function partHeaders(id: number, payload: Uint8Array): Array<Record<string, unknown>> {
  const parts = splitPayload(payload);
  return parts.map((_, i) =>
    i === parts.length - 1
      ? { t: 'part', id, seq: i, last: true, sha256: sha256Hex(payload) }
      : { t: 'part', id, seq: i, last: false },
  );
}

/** 应答帧里允许出现的错误码:封闭码表内;其余按协议违例处理。 */
export function isWireErrorCode(c: unknown): c is KwErrorCode {
  return typeof c === 'string' && Object.hasOwn(EXIT_CODE_OF, c);
}

/** `reason` 只放行固定形状的枚举词;其余换兜底词(不回显路径、主机、内容)。 */
export function wireReason(r: unknown): string | undefined {
  return typeof r === 'string' && REASON.test(r) ? r : undefined;
}

/** 远端违例帧的 reason(固定枚举词)。 */
export const isFatalReason = (r: unknown): boolean => typeof r === 'string' && REASON.test(r);

export { COND_ID, ALLOC_COND_ID, PROOF_ID };
