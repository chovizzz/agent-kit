/**
 * `object-real` 的网络装配:生产发送端(`object/https-send.ts`)外包两桶闸,生产 `object/s3.ts` 签名与请求;
 * 另有测试专用的签名删除(清理本次运行写下的对象;生产发布原语没有删除,§20.6)。
 * 只由 `test/object-real/*.test.ts` 引用(该目录只在 `vitest.object-real.config.ts` 里跑)。
 */
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { expect } from 'vitest';
import {
  createHttpsSend,
  HTTPS_SEND_DEFAULTS,
  parseHttpsOrigin,
} from '../../src/object/https-send.js';
import type { ObjectStore } from '../../src/object/port.js';
import { cloudflareBinding } from '../../src/object/publish-target.js';
import { createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpSend } from '../../src/object/s3.js';
import { amzDateOf, authorizationHeader, uriEncode } from '../../src/object/sigv4.js';
import { sha256Hex } from '../../src/util/hash.js';
import {
  bucketOfPath,
  cappedBody,
  deadlineSend,
  guardSend,
  inRunNamespace,
  isTransportFault,
  s3ErrorCode,
  sendOutcome,
  sendTally,
  signerOf,
} from './env.js';
import type { HttpAnswer } from './env.js';
import type { DeleteAnswer } from '../object/primitives.js';
import type { ObjectRealOn, Pair } from './env.js';

const clock = { now: () => new Date() };
/** 测试删除的应答体上限(删除的应答至多一段短的错误 XML)。 */
const DELETE_BODY_CAP = 65_536;

export type RealWorld = {
  /** 生产装配路径(`cloudflareBinding`)得到的版本桶原语,发布者凭证。 */
  publisherVersions(): ObjectStore;
  /**
   * 发送端只能在两个已加两桶闸的之间选(`tight` = 时限 1 毫秒),不收任意发送端。`onAnswer` 收到经这个原语发出的
   * 每个 HTTP 应答的投影(状态码与白名单错误码)。`signal`:期限到后经这个原语的每个请求(含列举的翻页)零发送即拒。
   */
  storeOf(
    bucket: string,
    pair: Pair,
    opts?: { tight?: boolean; onAnswer?: (a: HttpAnswer) => void; signal?: AbortSignal },
  ): ObjectStore;
  /**
   * 签名删除一个键;返回状态码与白名单错误码。只许两个测试桶、运行命名空间之下的键。整请求 30 秒时限;应答体超 64 KiB 即中止并报固定错误
   * (不解析截断的正文)。
   */
  remove(bucket: string, pair: Pair, key: string): Promise<DeleteAnswer>;
  /** 发送结局计数(`PRIM-SEND` 行;只有封闭枚举与固定角色标签)。 */
  sendLines(): string[];
  /** 结局不确定的写的个数(见 `sendTally`)。 */
  uncertainWrites(): number;
  /** 发出的请求总数(原语经计数的请求与测试删除)。 */
  requests(): number;
  /** 真网络上非注入的传输故障数(网络错 / 超时 / 5xx;含测试删除,不含故意 1 毫秒时限的发送端)。 */
  transportFaults(): number;
};

/** 当前用例 ID(用例全名最后一段的首个词:一致性套件的用例名是「ID 标题」;钩子里为 `hook`)。 */
function currentCase(): string {
  const name = expect.getState().currentTestName;
  const id = name?.split(' > ').pop()?.split(' ')[0] ?? 'hook';
  return /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : 'other';
}

export function realWorld(cfg: ObjectRealOn): RealWorld {
  const buckets = [cfg.bucket, cfg.authBucket];
  const send = guardSend(createHttpsSend(), cfg.origin, buckets);
  const tightSend = guardSend(
    createHttpsSend({ ...HTTPS_SEND_DEFAULTS, timeoutMs: 1 }),
    cfg.origin,
    buckets,
  );
  const o = parseHttpsOrigin(cfg.origin)!;
  const tally = sendTally(currentCase);
  /** 角色标签只用固定字面量:配置里的三份凭证按身份认,其余(故意配错的)记 `bad`。 */
  const labelOf = (bucket: string, pair: Pair, s: HttpSend): string => {
    const role =
      pair === cfg.publish
        ? 'publisher'
        : pair === cfg.read
          ? 'reader'
          : pair === cfg.pull
            ? 'pull'
            : 'bad';
    return `${role}@${bucket === cfg.bucket ? 'ver' : 'auth'}${s === tightSend ? '+tight' : ''}`;
  };
  // 测试删除也走显式 Agent:不用全局 Agent(可能按环境变量走代理),显式校验证书,不复用连接
  const deleteAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: true });
  let deletes = 0;

  return {
    publisherVersions: () =>
      cloudflareBinding(
        {
          endpoint: cfg.origin,
          bucket: cfg.bucket,
          accountId: cfg.account,
          ...signerOf(cfg.publish),
        },
        { send: tally.wrap(send, labelOf(cfg.bucket, cfg.publish, send)), clock },
      ).store,
    storeOf: (bucket, pair, opts = {}) => {
      const s = opts.tight === true ? tightSend : send;
      return createS3ObjectStore(
        { origin: cfg.origin, bucket, region: 'auto', ...signerOf(pair) },
        {
          send: deadlineSend(
            tally.wrap(s, labelOf(bucket, pair, s), opts.onAnswer, s === tightSend),
            opts.signal,
          ),
          clock,
        },
      );
    },
    sendLines: () => tally.lines(),
    uncertainWrites: () => tally.uncertainWrites(),
    requests: () => tally.requests() + deletes,
    transportFaults: () => tally.transportFaults(),
    remove(bucket, pair, key) {
      const path = `/${bucket}/${uriEncode(key, true)}`;
      // 只删运行命名空间里的键(itest/<UTC 时间>-<随机>/ 之下):桶内的破坏范围也有闸
      if (!buckets.includes(bucket) || bucketOfPath(path) !== bucket || !inRunNamespace(key))
        return Promise.reject(new Error('OBJECT_REAL_GUARD'));
      deletes++;
      const amzDate = amzDateOf(new Date());
      const payloadHash = sha256Hex(new Uint8Array(0));
      const headers = { host: o.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
      const signed = authorizationHeader({
        method: 'DELETE',
        path,
        query: [],
        headers,
        payloadHash,
        amzDate,
        region: 'auto',
        service: 's3',
        ...signerOf(pair),
      });
      return new Promise<DeleteAnswer>((resolve, reject) => {
        let settled = false;
        let res: IncomingMessage | undefined;
        let r: ClientRequest | undefined;
        // 所有终止路径都经这里:清时限、断开请求与应答,只用固定消息(底层错误文本可能带账号标识的主机名)
        const end = (f: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          f();
        };
        const fail = (msg: string): void =>
          end(() => {
            if (msg !== 'OBJECT_REAL_DELETE_BODY_TOO_LARGE') tally.noteFault();
            res?.destroy();
            r?.destroy();
            reject(new Error(msg));
          });
        // 整请求时限(连接、发送、收完应答),不是空闲时限
        const timer = setTimeout(() => fail('OBJECT_REAL_DELETE_TIMEOUT'), 30_000);
        try {
          r = https.request(
            {
              hostname: o.hostname,
              port: o.port,
              method: 'DELETE',
              path,
              headers: { ...headers, ['authorization']: signed },
              agent: deleteAgent,
              rejectUnauthorized: true,
            },
            (m) => {
              res = m;
              const body = cappedBody(DELETE_BODY_CAP);
              const declared = Number(m.headers['content-length']);
              if (Number.isFinite(declared) && declared > DELETE_BODY_CAP)
                return fail('OBJECT_REAL_DELETE_BODY_TOO_LARGE');
              m.on('data', (c: Buffer) => {
                if (!body.add(c)) fail('OBJECT_REAL_DELETE_BODY_TOO_LARGE');
              });
              m.on('end', () =>
                end(() => {
                  const status = m.statusCode ?? 0;
                  if (isTransportFault(sendOutcome({ status }))) tally.noteFault();
                  resolve({ status, code: s3ErrorCode(body.bytes()) });
                }),
              );
              m.on('error', () => fail('OBJECT_REAL_DELETE_NETWORK'));
              // 应答没收完连接就断了:不把半截当完整应答
              m.on('close', () => {
                if (!m.complete) fail('OBJECT_REAL_DELETE_NETWORK');
              });
            },
          );
          r.on('error', () => fail('OBJECT_REAL_DELETE_NETWORK'));
          r.end();
        } catch {
          // 请求构造同步抛错(如头值非法):同样收敛,不留时限,不转述原错误
          fail('OBJECT_REAL_DELETE_NETWORK');
        }
      });
    },
  };
}
