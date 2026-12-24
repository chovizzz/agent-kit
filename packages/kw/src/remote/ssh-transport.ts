/**
 * KW6 §20.5 ssh 后端的本机侧:目的地 = 配置字面量、固定 ssh 参数、帧协议客户端、`RemoteBackend` 端口实现。
 * `child_process` 的文件级例外之一(依赖闸 NET_ALLOW 窄名单):只以参数数组启动 `ssh`,不经 shell。
 *
 * 不变量(失败时的行为):
 *  - 主机、端口、用户只来自 `storage.ssh`,不读 ssh 客户端配置(`-F none`),固定附加 §20.5 列出的选项;`dir` 与一切数据只经帧传送,
 *    不进命令行。指纹未知或不符 → ssh 自己拒绝,本机得 `E_BACKEND_IO`,零业务帧被远端处理。
 *  - 请求发出之前的任何传输失败都是「确定未提交」(`E_BACKEND_IO`);提交 / 分配请求发出之后会话断开或超时 → `unknown`。
 *  - 条件令牌与证明绑定签发它的会话:会话断开后,新会话不接受旧令牌 / 旧证明(`E_INTERNAL`,不发送)。
 *  - 远端应答逐帧校验(id、分段序号与摘要、载荷上限、字段形状);不合 → `E_BACKEND_PROTO` 并断开。
 *  - 远端只在有在途请求时说话:没有在途请求时到达的帧 → 立即 `E_BACKEND_PROTO{unsolicited}` 并断开;
 *    一个应答收完后缓冲里还有帧 → `E_BACKEND_PROTO{trailing}` 并断开(该请求按「已发出」处理)。不等下一个请求才发现。
 */
import { spawn } from 'node:child_process';
import { KwError } from '../ports/errors.js';
import type { KwErrorCode } from '../ports/errors.js';
import type { Anchor, Key, Pointer, VerifiedRelease } from '../ports/release.js';
import type {
  CondToken,
  HeadView,
  RemoteBackend,
  RemoteHead,
  RemotePublishTarget,
} from '../ports/remote.js';
import { createCondTokens } from '../publish/commit.js';
import { isSafeId } from '../publish/layout.js';
import { PostLinearizationError } from '../publish/types.js';
import type { RepairReport } from '../publish/types.js';
import { normalizeStorageEndpoint } from '../util/endpoint.js';
import { sha256Hex } from '../util/hash.js';
import {
  FrameDecoder,
  MAX_BODY,
  OP_TIMEOUT_MS,
  PAYLOAD_CAP,
  PROTO,
  assertUploadPaths,
  encodeFrame,
  isReleaseObjectPath,
  isRemoteDirShape,
  isWireErrorCode,
  wireReason,
} from './protocol.js';
import type { Frame, OpName, SetupRecord } from './protocol.js';
import { anchorOf, assertHeadShape } from './resolve.js';

// ---------------------------------------------------------------------------------------------
// 目的地(配置字面量)与 ssh 参数
// ---------------------------------------------------------------------------------------------

export type SshDest = {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly dir: string;
};

const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SSH_USER = /^[a-z_][a-z0-9_-]*$/;
const SSH_SCHEME = ['ssh', '//'].join(':');

const cfgBad = (key: string, reason: string): KwError =>
  new KwError('E_CONFIG', { path: `storage.ssh.${key}`, reason });

/**
 * `storage.ssh` 的形状校验(本机侧;远端握手对 `dir` 再核一次)。`user` 缺失 → `E_CONFIG_HALF`;其余不合 → `E_CONFIG`。
 * 返回校验过的冻结对象,之后只用它。
 */
export function sshDestOf(raw: {
  host?: unknown;
  port?: unknown;
  user?: unknown;
  dir?: unknown;
}): SshDest {
  if (raw.user === undefined) throw new KwError('E_CONFIG_HALF', { keys: 'storage.ssh.user' });
  const { host, user, dir } = raw;
  const port = raw.port === undefined ? 22 : raw.port;
  // MUTATION-ANCHOR: M-SSH-DEST-SHAPE
  if (typeof host !== 'string' || host.length > 253 || !SSH_HOST.test(host))
    throw cfgBad('host', 'shape');
  if (typeof user !== 'string' || user.length > 32 || !SSH_USER.test(user))
    throw cfgBad('user', 'shape');
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw cfgBad('port', 'shape');
  if (!isRemoteDirShape(dir)) throw cfgBad('dir', 'shape');
  return Object.freeze({ host, port, user, dir });
}

/** 审批目的地 / 目标身份:`ssh://<主机>:<端口><目录>`(§20.9,规范化同存放审批)。 */
export function sshEndpointOf(dest: SshDest): string {
  const n = normalizeStorageEndpoint(`${SSH_SCHEME}${dest.host}:${dest.port}${dest.dir}`);
  if (n === null) throw cfgBad('dir', 'shape');
  return n;
}

/** §20.5 固定附加的选项(别名、跳板、代理、转发、连接复用一律关)。 */
export const SSH_FIXED_OPTIONS: readonly string[] = Object.freeze([
  'BatchMode=yes',
  // MUTATION-ANCHOR: M-SSH-HOSTKEY-STRICT
  'StrictHostKeyChecking=yes',
  'ForwardAgent=no',
  'ClearAllForwardings=yes',
  'PermitLocalCommand=no',
  'ProxyCommand=none',
  'ProxyJump=none',
  'ControlMaster=no',
  'ControlPath=none',
  'CanonicalizeHostname=no',
]);

/** 远端固定命令(不含任何数据)。 */
export const REMOTE_COMMAND: readonly string[] = Object.freeze(['kw', 'remote-store', '--stdio']);

/**
 * 测试缝:指定 known_hosts 与身份文件(一次性 sshd 容器用,不碰使用者的 `~/.ssh`)。生产装配不传(依赖闸钉住)。
 */
export type SshTrustFiles = { readonly knownHosts: string; readonly identity: string };

/** ssh 的参数数组(不经 shell)。 */
export function sshArgv(dest: SshDest, trust?: SshTrustFiles): string[] {
  // MUTATION-ANCHOR: M-SSH-DEST-LITERAL
  const head = ['-F', 'none'];
  const fixed = SSH_FIXED_OPTIONS.flatMap((o) => ['-o', o]);
  const pinned =
    trust === undefined
      ? []
      : [
          '-o',
          `UserKnownHostsFile=${trust.knownHosts}`,
          '-o',
          'GlobalKnownHostsFile=none',
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'IdentityAgent=none',
          '-i',
          trust.identity,
        ];
  // MUTATION-ANCHOR: M-SSH-NO-ARGV-DATA
  const tail = ['--', dest.host, ...REMOTE_COMMAND];
  return [...head, ...fixed, ...pinned, '-p', String(dest.port), '-l', dest.user, ...tail];
}

// ---------------------------------------------------------------------------------------------
// 子进程端口
// ---------------------------------------------------------------------------------------------

/** 一个已启动的子进程(只暴露字节流与退出)。 */
export type Spawned = {
  write(b: Uint8Array): void;
  end(): void;
  kill(): void;
  onData(cb: (b: Uint8Array) => void): void;
  /** 退出(含启动失败,code 为 null)。只回调一次。 */
  onExit(cb: (code: number | null) => void): void;
};

/** 以参数数组与完整给定的环境启动(不继承宿主环境,不经 shell)。 */
export type SpawnPort = (
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) => Spawned;

/** 真实现:`child_process.spawn`,stderr 丢弃(不进结果、不进日志)。 */
export function nodeSpawnPort(): SpawnPort {
  return (file, args, env) => {
    const c = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'ignore'], env, shell: false });
    let exited = false;
    const exitCbs: Array<(code: number | null) => void> = [];
    const fire = (code: number | null): void => {
      if (exited) return;
      exited = true;
      for (const cb of exitCbs) cb(code);
    };
    c.on('error', () => fire(null));
    c.on('close', (code) => fire(code));
    c.stdin?.on('error', () => undefined);
    return {
      write: (b) => void c.stdin?.write(b),
      end: () => void c.stdin?.end(),
      kill: () => void c.kill('SIGKILL'),
      onData: (cb) => void c.stdout?.on('data', (d: Uint8Array) => cb(new Uint8Array(d))),
      onExit: (cb) => {
        if (exited) cb(null);
        else exitCbs.push(cb);
      },
    };
  };
}

/** 传给 ssh 的环境:只取连接需要的几个变量(代理套接字、主目录、PATH),其余不继承。 */
export function sshEnvOf(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK']) {
    const v = env[k];
    if (typeof v === 'string' && v !== '') out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------------------------

/** 传输失败:`sent` = 请求帧已交给 ssh(之后的结论只能是「不确定」)。 */
class TransportError extends Error {
  constructor(
    readonly sent: boolean,
    readonly kw: KwError,
  ) {
    super('transport');
    this.name = 'TransportError';
  }
}

type Reply = { header: Record<string, unknown>; payload: Uint8Array };

const proto = (reason: string): KwError => new KwError('E_BACKEND_PROTO', { reason });
const io = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });

export type SessionDeps = {
  spawn: SpawnPort;
  file: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  after: (ms: number, fn: () => void) => () => void;
  opTimeoutMs?: number;
};

/** 一个 ssh 会话 = 一个远端助手进程。一次只有一个在途请求。 */
export class Session {
  private readonly proc: Spawned;
  private readonly dec = new FrameDecoder();
  private readonly frames: Frame[] = [];
  private wake: (() => void) | null = null;
  private failure: KwError | null = null;
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private greeted = false;
  /** 有请求已写出、应答未收完。 */
  private inFlight = false;
  dirState: 'present' | 'absent' | null = null;
  /** 握手应答里的 `purge_cap` 原值(未校验;旧版助手没有这个字段 -> undefined)。只由清除端口核对(§20.19 第 1 条)。 */
  purgeCap: unknown = undefined;

  constructor(private readonly d: SessionDeps) {
    this.proc = d.spawn(d.file, d.args, d.env);
    this.proc.onData((b) => {
      if (this.failure !== null) return;
      try {
        this.frames.push(...this.dec.push(b));
      } catch {
        this.fail(proto('response_frame'));
        return;
      }
      // MUTATION-ANCHOR: M-SSH-CLIENT-UNSOLICITED
      if (!this.inFlight) {
        this.fail(proto('unsolicited'));
        return;
      }
      this.poke();
    });
    this.proc.onExit((code) => {
      // 握手之前退出:ssh 自身失败(连接、指纹、认证;255)= 传输失败;其余 = 远端无助手或版本不符
      if (!this.greeted) this.fail(code === 255 || code === null ? io('ssh') : proto('no_helper'));
      else this.fail(io('closed'));
    });
  }

  get alive(): boolean {
    return this.failure === null;
  }

  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private fail(e: KwError): void {
    if (this.failure === null) this.failure = e;
    this.proc.kill();
    this.poke();
  }

  close(): void {
    this.proc.end();
    if (this.failure === null) this.failure = io('closed');
    this.poke();
  }

  kill(): void {
    this.fail(io('killed'));
  }

  private async nextFrame(deadline: { hit: boolean }): Promise<Frame> {
    for (;;) {
      const f = this.frames.shift();
      if (f !== undefined) return f;
      if (this.failure !== null) throw this.failure;
      if (deadline.hit) throw io('timeout');
      await new Promise<void>((r) => (this.wake = r));
    }
  }

  /** 握手:固定本会话的 `dir`。 */
  async hello(dir: string): Promise<'present' | 'absent'> {
    const r = await this.request('hello', { proto: PROTO, dir });
    const h = r.header;
    // MUTATION-ANCHOR: M-SSH-PROTO-CLIENT
    if (h['proto'] !== PROTO) {
      this.fail(proto('proto'));
      throw proto('proto');
    }
    const st = h['dir_state'];
    if (st !== 'present' && st !== 'absent') {
      this.fail(proto('response_shape'));
      throw proto('response_shape');
    }
    this.greeted = true;
    this.dirState = st;
    this.purgeCap = h['purge_cap'];
    return st;
  }

  /**
   * 发一个请求并收完整应答。远端 `err` → 抛对应 `KwError`(只带 reason 枚举);违例 / 畸形 / 断开 → `TransportError`。
   */
  request(op: OpName, fields: Record<string, unknown>, body?: Uint8Array): Promise<Reply> {
    const run = this.chain.then(() => this.send(op, fields, body));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async send(
    op: OpName,
    fields: Record<string, unknown>,
    body?: Uint8Array,
  ): Promise<Reply> {
    if (this.failure !== null) throw new TransportError(false, this.failure);
    const id = this.nextId++;
    const deadline = { hit: false };
    const cancel = this.d.after(this.d.opTimeoutMs ?? OP_TIMEOUT_MS, () => {
      deadline.hit = true;
      this.fail(io('timeout'));
    });
    this.inFlight = true;
    try {
      this.proc.write(encodeFrame({ op, id, ...fields }, body));
      let first: Frame;
      try {
        first = await this.nextFrame(deadline);
      } catch (e) {
        throw new TransportError(true, e instanceof KwError ? e : io('closed'));
      }
      const h = first.header;
      if (h['t'] === 'fatal') {
        this.fail(proto('remote_fatal'));
        throw new TransportError(true, proto('remote_fatal'));
      }
      if (h['id'] !== id || first.body.length !== 0) return this.bad();
      if (h['t'] === 'err') {
        const code = h['code'];
        const keys = Object.keys(h).sort().join(',');
        if (!isWireErrorCode(code) || !/^blen,code,id,(reason,)?t$/.test(keys)) return this.bad();
        const reason = wireReason(h['reason']);
        if (h['reason'] !== undefined && reason === undefined) return this.bad();
        this.drained();
        throw new KwError(code as KwErrorCode, reason === undefined ? {} : { reason });
      }
      if (h['t'] !== 'ok') return this.bad();
      const parts = h['parts'];
      if (typeof parts !== 'number' || !Number.isSafeInteger(parts) || parts < 0) return this.bad();
      const cap = PAYLOAD_CAP[op];
      if (parts > Math.ceil(cap / MAX_BODY)) return this.bad();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (let seq = 0; seq < parts; seq++) {
        let f: Frame;
        try {
          f = await this.nextFrame(deadline);
        } catch (e) {
          throw new TransportError(true, e instanceof KwError ? e : io('closed'));
        }
        const p = f.header;
        const last = seq === parts - 1;
        if (p['t'] !== 'part' || p['id'] !== id || p['seq'] !== seq || p['last'] !== last)
          return this.bad();
        size += f.body.length;
        if (size > cap) return this.bad();
        chunks.push(f.body);
        if (last) {
          const all = new Uint8Array(size);
          let off = 0;
          for (const c of chunks) {
            all.set(c, off);
            off += c.length;
          }
          if (p['sha256'] !== sha256Hex(all)) return this.bad();
          this.drained();
          return { header: h, payload: all };
        }
      }
      this.drained();
      return { header: h, payload: new Uint8Array(0) };
    } catch (e) {
      if (e instanceof TransportError || e instanceof KwError) throw e;
      throw new TransportError(true, proto('response'));
    } finally {
      this.inFlight = false;
      cancel();
    }
  }

  /** 应答收完时缓冲须为空:多出的帧(同一块字节里跟在应答后面)= 违例,不留给下一个请求。 */
  private drained(): void {
    // MUTATION-ANCHOR: M-SSH-CLIENT-TRAILING
    if (this.frames.length > 0 || this.dec.pending > 0) this.bad('trailing');
  }

  private bad(reason = 'response'): never {
    this.fail(proto(reason));
    throw new TransportError(true, proto(reason));
  }
}

// ---------------------------------------------------------------------------------------------
// 后端
// ---------------------------------------------------------------------------------------------

export type SshBackendDeps = {
  dest: SshDest;
  spawn: SpawnPort;
  /** 宿主环境(只取 `sshEnvOf` 列出的变量)。 */
  env: Readonly<Record<string, string | undefined>>;
  after: (ms: number, fn: () => void) => () => void;
  /** ssh 可执行文件;缺省 `ssh`(按 PATH)。 */
  sshFile?: string;
  /** 测试缝(见 `SshTrustFiles`)。 */
  trust?: SshTrustFiles;
  /** 测试缝:第 k 个版本对象发送之前(k 从 1 起;`mid_upload(k)`)。 */
  onPut?: (k: number) => Promise<void>;
  opTimeoutMs?: number;
};

export type SshDiag = RepairReport;

type CondRef = { session: Session; id: string };
type ProofMeta = { session: Session; id: string; anchor: Anchor; targetId: string };

export const asBool = (v: unknown): boolean => {
  if (typeof v !== 'boolean') throw proto('response_shape');
  return v;
};

export function parseJson(b: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    throw proto('response_shape');
  }
}

function parseRepair(b: Uint8Array): RepairReport {
  const o = parseJson(b) as Record<string, unknown> | null;
  if (
    typeof o !== 'object' ||
    o === null ||
    typeof o['torn_journal_moved'] !== 'boolean' ||
    !['none', 'done', 'abort'].includes(o['intent_resolved'] as string) ||
    typeof o['current_tmp_removed'] !== 'number' ||
    !Array.isArray(o['tmp_removed']) ||
    !(o['tmp_removed'] as unknown[]).every((x) => typeof x === 'string')
  )
    throw proto('response_shape');
  return {
    torn_journal_moved: o['torn_journal_moved'] as boolean,
    intent_resolved: o['intent_resolved'] as RepairReport['intent_resolved'],
    current_tmp_removed: o['current_tmp_removed'] as number,
    tmp_removed: [...(o['tmp_removed'] as string[])],
  };
}

/** 把会话层错误换成端口错误:传输失败 → 其 KwError(`E_BACKEND_IO` / `E_BACKEND_PROTO`)。 */
export const portError = (e: unknown): unknown => (e instanceof TransportError ? e.kw : e);

/**
 * ssh 后端的全部端口(一个实例 = 一个本机进程的视角)。会话惰性建立;断开后下一次调用建新会话(新握手)。
 * `close()` 结束当前会话(远端进程随 stdin 关闭退出)。
 */
export function createSshBackend(
  d: SshBackendDeps,
): RemoteBackend<SshDiag> & { close(): void; kill(): void } {
  const endpoint = sshEndpointOf(d.dest);
  const targetId = endpoint;
  const argv = sshArgv(d.dest, d.trust);
  const env = sshEnvOf(d.env);
  let cur: Session | null = null;
  let opening: Promise<Session> | null = null;

  async function session(): Promise<Session> {
    if (cur !== null && cur.alive) return cur;
    if (opening !== null) return opening;
    opening = (async () => {
      const s = new Session({
        spawn: d.spawn,
        file: d.sshFile ?? 'ssh',
        args: argv,
        env,
        after: d.after,
        ...(d.opTimeoutMs === undefined ? {} : { opTimeoutMs: d.opTimeoutMs }),
      });
      try {
        const st = await s.hello(d.dest.dir);
        if (st !== 'present') {
          s.close();
          throw new KwError('E_STORE_CORRUPT', { reason: 'not_initialized' });
        }
      } catch (e) {
        s.kill();
        throw portError(e);
      }
      cur = s;
      return s;
    })();
    try {
      return await opening;
    } finally {
      opening = null;
    }
  }

  async function call(op: OpName, fields: Record<string, unknown>, body?: Uint8Array) {
    const s = await session();
    try {
      return { s, r: await s.request(op, fields, body) };
    } catch (e) {
      throw portError(e);
    }
  }

  const tokens = createCondTokens<CondRef>();
  const allocTokens = createCondTokens<CondRef>();
  const proofs = new WeakMap<object, ProofMeta>();

  async function headRead(): Promise<{ s: Session; view: HeadView; cond: string }> {
    const { s, r } = await call('head_read', {});
    const cond = r.header['cond'];
    if (typeof cond !== 'string') throw proto('response_shape');
    const j = parseJson(r.payload) as Record<string, unknown> | null;
    if (typeof j !== 'object' || j === null || Array.isArray(j)) throw proto('response_shape');
    // 跨信任边界:结构校验后只用这一份
    const view = assertHeadShape({ pointer: j['pointer'], history: j['history'] });
    return { s, view, cond };
  }

  const target: RemotePublishTarget<SshDiag> = {
    targetId,
    async repair() {
      const { r } = await call('repair', {});
      return { diagnostics: parseRepair(r.payload) };
    },
    async writePrefix(release) {
      const files = [...release.files].sort((a, b) => (a.path < b.path ? -1 : 1));
      assertUploadPaths(files.map((f) => f.path));
      const total = files.reduce((n, f) => n + f.bytes.length, 0);
      await call('stage_begin', {
        release_id: release.release.release_id,
        files: files.length,
        bytes: total,
      });
      let k = 0;
      for (const f of files) {
        await d.onPut?.(++k);
        const n = Math.max(1, Math.ceil(f.bytes.length / MAX_BODY));
        for (let seq = 0; seq < n; seq++) {
          const end = Math.min(f.bytes.length, (seq + 1) * MAX_BODY);
          const chunk = f.bytes.subarray(seq * MAX_BODY, end);
          const last = seq === n - 1;
          await call(
            'stage_part',
            last
              ? { path: f.path, seq, last, sha256: sha256Hex(f.bytes) }
              : { path: f.path, seq, last },
            chunk,
          );
        }
      }
      await call('prefix_write', {});
    },
    async verify(releaseId, expected) {
      const { s, r } = await call('verify', {
        release_id: releaseId,
        release_sha256: expected.release_sha256,
      });
      const pid = r.header['proof'];
      if (typeof pid !== 'string') throw proto('response_shape');
      const proof = Object.freeze({
        release_id: expected.release_id,
        release_sha256: expected.release_sha256,
      });
      proofs.set(proof, { session: s, id: pid, anchor: anchorOf(expected), targetId });
      return proof as unknown as VerifiedRelease;
    },
    pointer: {
      async read(): Promise<RemoteHead> {
        const { s, view, cond } = await headRead();
        return Object.freeze({
          pointer: view.pointer,
          history: view.history,
          cond: tokens.mint({ session: s, id: cond }),
        });
      },
      async highWater(): Promise<Key | null> {
        const { r } = await call('high_water', {});
        const k = r.header['key'];
        if (k === null) return null;
        const o = k as Record<string, unknown>;
        if (
          typeof o !== 'object' ||
          !Number.isSafeInteger(o['generation']) ||
          !Number.isSafeInteger(o['revision'])
        )
          throw proto('response_shape');
        return { generation: o['generation'] as number, revision: o['revision'] as number };
      },
      async commit(head, next: Pointer, proof) {
        const ref = tokens.redeem(head.cond);
        const meta =
          typeof proof === 'object' && proof !== null ? proofs.get(proof as object) : undefined;
        // 证明只认本实例 verify 签发、绑定本目标与 next 元组的那一个(§20.1 M-RS-PROOF-TARGET)
        // MUTATION-ANCHOR: M-SSH-PROOF-BIND
        if (
          meta === undefined ||
          meta.targetId !== targetId ||
          meta.anchor.release_id !== next.release_id ||
          meta.anchor.release_sha256 !== next.release_sha256 ||
          meta.anchor.generation !== next.generation ||
          meta.anchor.revision !== next.revision
        )
          throw new KwError('E_INTERNAL', { reason: 'proof' });
        // 令牌与证明绑定签发它们的会话:新会话(新远端进程)不能复用(FM12)
        // MUTATION-ANCHOR: M-SSH-PROOF-SESSION
        if (ref.session !== meta.session || ref.session !== cur || !ref.session.alive)
          throw new KwError('E_INTERNAL', { reason: 'proof_session' });
        let r: Reply;
        try {
          r = await ref.session.request('commit', {
            cond: ref.id,
            proof: meta.id,
            next: {
              v: 1,
              release_id: next.release_id,
              generation: next.generation,
              revision: next.revision,
              release_sha256: next.release_sha256,
              commit_seq: next.commit_seq,
            },
          });
        } catch (e) {
          // 请求已发出而会话断开 / 超时 / 违例:结果不确定(§20.7)
          // MUTATION-ANCHOR: M-SSH-COMMIT-UNKNOWN
          if (e instanceof TransportError) {
            if (e.sent) return { fact: 'unknown' };
            throw e.kw;
          }
          throw e;
        }
        const fact = r.header['fact'];
        if (fact !== 'applied' && fact !== 'not_applied') return { fact: 'unknown' };
        if (r.header['post'] === true)
          throw new PostLinearizationError(new Error('remote_post_linearization'));
        return { fact };
      },
    },
  };

  const backend: RemoteBackend<SshDiag> & { close(): void; kill(): void } = {
    kind: 'ssh',
    ownerBuckets: null,
    target,
    source: {
      targetId,
      async readHead() {
        return (await headRead()).view;
      },
      async get(releaseId, path) {
        if (!isSafeId(releaseId) || !isReleaseObjectPath(path))
          throw new KwError('E_RELEASE_TAMPERED', { reason: 'path' });
        return (await call('get', { release_id: releaseId, path })).r.payload;
      },
      async list(releaseId) {
        if (!isSafeId(releaseId)) throw new KwError('E_RELEASE_TAMPERED', { reason: 'path' });
        const j = parseJson((await call('list', { release_id: releaseId })).r.payload);
        if (!Array.isArray(j) || !j.every((x) => typeof x === 'string'))
          throw proto('response_shape');
        return j as string[];
      },
    },
    init: {
      async readInit() {
        const { r } = await call('init_read', {});
        const owner = asBool(r.header['owner']);
        // 撤销记录随同一次 init_read 应答带回(不另加往返);形状在这里就核
        const revoked = asBool(r.header['revoked']);
        return {
          owner: owner ? r.payload : null,
          ready: asBool(r.header['ready']),
          nonEmpty: asBool(r.header['non_empty']),
          readRevoked: () => Promise.resolve(revoked),
        };
      },
    },
    alloc: {
      async read() {
        const { s, r } = await call('alloc_read', {});
        const cond = r.header['cond'];
        if (typeof cond !== 'string') throw proto('response_shape');
        const has = asBool(r.header['record']);
        return {
          record: has ? r.payload : null,
          cond: allocTokens.mint({ session: s, id: cond }) as CondToken,
        };
      },
      async write(cond, bytes) {
        const ref = allocTokens.redeem(cond);
        if (ref.session !== cur || !ref.session.alive)
          throw new KwError('E_BACKEND_IO', { reason: 'session_lost' });
        let r: Reply;
        try {
          r = await ref.session.request('alloc_write', { cond: ref.id }, bytes);
        } catch (e) {
          if (e instanceof TransportError) {
            if (e.sent) return { fact: 'unknown' };
            throw e.kw;
          }
          throw e;
        }
        const fact = r.header['fact'];
        if (fact !== 'applied' && fact !== 'not_applied') return { fact: 'unknown' };
        return { fact };
      },
    },
    destination: { adapter: 'ssh', endpoint, account: d.dest.user },
    // ssh 的密钥取自代理或缺省身份文件,没有凭证环境变量;认证失败在连接时报 E_BACKEND_IO
    credentialsPresent: () => true,
    close() {
      cur?.close();
      cur = null;
    },
    kill() {
      cur?.kill();
      cur = null;
    },
  };
  return backend;
}

// ---------------------------------------------------------------------------------------------
// setup 的远端操作(资源管理,不传语料字节;§20.9 不要求 storage 审批)
// ---------------------------------------------------------------------------------------------

export type SshSetupClient = {
  /** 握手:远端版本与目录状态。 */
  probe(): Promise<'present' | 'absent'>;
  mkdir(): Promise<void>;
  readInit(): Promise<{
    owner: Uint8Array | null;
    ready: boolean;
    alloc: boolean;
    nonEmpty: boolean;
    revoked: boolean;
  }>;
  put(name: SetupRecord, bytes: Uint8Array): Promise<'created' | 'same' | 'present'>;
  close(): void;
};

export function createSshSetupClient(d: SshBackendDeps): SshSetupClient {
  const argv = sshArgv(d.dest, d.trust);
  const env = sshEnvOf(d.env);
  let cur: Session | null = null;
  const open = async (): Promise<Session> => {
    if (cur !== null && cur.alive) return cur;
    const s = new Session({
      spawn: d.spawn,
      file: d.sshFile ?? 'ssh',
      args: argv,
      env,
      after: d.after,
      ...(d.opTimeoutMs === undefined ? {} : { opTimeoutMs: d.opTimeoutMs }),
    });
    try {
      await s.hello(d.dest.dir);
    } catch (e) {
      s.kill();
      throw portError(e);
    }
    cur = s;
    return s;
  };
  const req = async (op: OpName, fields: Record<string, unknown>, body?: Uint8Array) => {
    const s = await open();
    try {
      return await s.request(op, fields, body);
    } catch (e) {
      throw portError(e);
    }
  };
  return {
    async probe() {
      const s = await open();
      return s.dirState as 'present' | 'absent';
    },
    async mkdir() {
      const s = await open();
      if (s.dirState === 'present') return;
      await req('setup_mkdir', {});
      s.dirState = 'present';
    },
    async readInit() {
      const r = await req('init_read', {});
      return {
        owner: asBool(r.header['owner']) ? r.payload : null,
        ready: asBool(r.header['ready']),
        alloc: asBool(r.header['alloc']),
        nonEmpty: asBool(r.header['non_empty']),
        revoked: asBool(r.header['revoked']),
      };
    },
    async put(name, bytes) {
      const r = await req('setup_put', { name }, bytes);
      const res = r.header['result'];
      if (res !== 'created' && res !== 'same' && res !== 'present') throw proto('response_shape');
      return res;
    },
    close() {
      cur?.close();
      cur = null;
    },
  };
}
