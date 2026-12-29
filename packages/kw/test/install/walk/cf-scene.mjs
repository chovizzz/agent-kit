#!/usr/bin/env node
// KW7 7f 走通 cloudflare 分支的现场清理(CONTRACT §21.14):删本次部署的 Worker 与两个固定桶里的全部对象,然后复核。
//   node cf-scene.mjs <包目录的 dist/>    账号标识与管理凭证只从环境变量读。
// 管理凭证是整账户的,所以资源名固定(与真账号测试同一组),发送端外包闸:别的桶、别的 Worker、删桶一律零发送即拒。
// 清理动作尽力做完(单项失败不挡后面),结论只看复核:有残留或查不到 = 退出 1。输出只有计数,不带键名与取值。
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cfGate } from './cf-gate.mjs';

export const CF_SCENE = Object.freeze({
  bucket: 'kw-itest-wk',
  authBucket: 'kw-itest-wk-auth',
  worker: 'kw-itest-wk',
  project: 'demo',
});

const API_HOST = 'api.cloudflare.com';
const API_ORIGIN = `${['https', ''].join(':')}//${API_HOST}`;

/** 解码后会改变路径分段或目标的段:`.`、`..`、带分隔符,或解不出来。 */
function rewritesPath(/** @type {string} */ seg) {
  try {
    const d = decodeURIComponent(seg);
    return d === '.' || d === '..' || d.includes('/') || d.includes('\\');
  } catch {
    return true;
  }
}

/**
 * 清理允许发出的请求。平台接口:令牌核验的两个 GET、本 Worker 的设置读取与删除;对象接口:两个固定桶里的
 * 列举与单键删除。
 * @param {{ account: string, objectOrigin: string }} at
 * @param {{ method: string, origin: string, path: string }} req
 */
export function sceneAllowed(at, req) {
  const { method, origin, path } = req;
  if (path.includes('..') || path.includes('#') || path.includes('\\')) return false;
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SCENE-SEGMENTS(不解码看段 -> `%2e%2e` 之类经规范化指向别的桶)
  if (path.split('?', 1)[0]?.split('/').some(rewritesPath) === true) return false;
  if (origin === API_ORIGIN) {
    const base = `/client/v4/accounts/${at.account}`;
    if (
      method === 'GET' &&
      (path === `${base}/tokens/verify` || path === '/client/v4/user/tokens/verify')
    )
      return true;
    const script = `${base}/workers/scripts/${CF_SCENE.worker}`;
    return (
      (method === 'GET' && path === `${script}/settings`) ||
      (method === 'DELETE' && path === script)
    );
  }
  if (origin !== at.objectOrigin) return false;
  const q = path.indexOf('?');
  const p = q < 0 ? path : path.slice(0, q);
  for (const b of [CF_SCENE.bucket, CF_SCENE.authBucket]) {
    if (method === 'GET' && q >= 0 && p === `/${b}`) return true;
    if (method === 'DELETE' && q < 0 && p.startsWith(`/${b}/`) && p.length > b.length + 2)
      return true;
  }
  return false;
}

/**
 * 外包闸:不合即零发送拒。
 * @template {{ method: string, origin: string, path: string }} R
 * @template T
 * @param {(r: R) => Promise<T>} send
 * @param {{ account: string, objectOrigin: string }} at
 * @returns {(r: R) => Promise<T>}
 */
export function sceneGuard(send, at) {
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SCENE-GUARD(不核目标 -> 整账户凭证能删别的桶或别的 Worker)
  return (req) =>
    sceneAllowed(at, req) ? send(req) : Promise.reject(new Error('cf-scene: request refused'));
}

const TRIES = 3;

/**
 * @param {{
 *   deleteWorker(): Promise<number>,
 *   workerStatus(): Promise<number>,
 *   listKeys(bucket: string): Promise<readonly string[]>,
 *   deleteKey(bucket: string, key: string): Promise<number>,
 * }} ports
 * @returns {Promise<{ keysLeft: number | null, workerPresent: boolean | null, clean: boolean }>}
 */
export async function cleanScene(ports) {
  const attempt = async (/** @type {() => Promise<unknown>} */ f) => {
    for (let n = 0; n < TRIES; n++) {
      try {
        return { v: await f() };
      } catch {
        // 再试;用完次数 = 查不到
      }
    }
    return null;
  };
  const remove = (/** @type {() => Promise<number>} */ f) =>
    attempt(async () => {
      if (![200, 204, 404].includes(await f())) throw new Error('cf-scene: status');
    });
  const buckets = [CF_SCENE.bucket, CF_SCENE.authBucket];
  await remove(() => ports.deleteWorker());
  for (const b of buckets) {
    const keys = await attempt(() => ports.listKeys(b));
    for (const k of /** @type {readonly string[]} */ (keys?.v ?? []))
      await remove(() => ports.deleteKey(b, k));
  }
  /** @type {number | null} */
  let keysLeft = 0;
  for (const b of buckets) {
    const left = await attempt(() => ports.listKeys(b));
    if (left === null) keysLeft = null;
    else if (keysLeft !== null) keysLeft += /** @type {readonly string[]} */ (left.v).length;
  }
  const worker = await attempt(async () => {
    const s = await ports.workerStatus();
    if (s !== 200 && s !== 404) throw new Error('cf-scene: worker status');
    return s === 200;
  });
  const workerPresent = worker === null ? null : /** @type {boolean} */ (worker.v);
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SCENE-VERIFY(查不到当成干净 -> 云上留着资源而走通报通过)
  const clean = keysLeft === 0 && workerPresent === false;
  return { keysLeft, workerPresent, clean };
}

/** 生产端口:取构建产物里的签名与发送端(与 kw 自己发请求用的是同一份实现)。 */
async function portsFrom(/** @type {string} */ dist, /** @type {NodeJS.ProcessEnv} */ env) {
  const load = (/** @type {string} */ rel) => import(pathToFileURL(join(dist, rel)).href);
  const creds = await load('object/cf-credentials.js');
  const https = await load('object/https-send.js');
  const s3 = await load('object/s3.js');
  const sig = await load('object/sigv4.js');
  const { deletableKey } = await load('object/s3-purge.js');
  const account = /** @type {string} */ (env['KW_OBJ_REAL_ACCOUNT']);
  const admin = /** @type {string} */ (env['KW_OBJ_REAL_ADMIN']);
  const objectOrigin = creds.r2OriginOf(account);
  const send = sceneGuard(https.createHttpsPurgeSend(), { account, objectOrigin });
  const clock = { now: () => new Date() };
  const header = ['author', 'ization'].join('');
  const pair = creds.adminS3Pair({ adminValue: admin, account, send });
  const script = `/client/v4/accounts/${account}/workers/scripts/${CF_SCENE.worker}`;
  const api = async (/** @type {string} */ method, /** @type {string} */ path) =>
    (
      await send({
        method,
        origin: API_ORIGIN,
        path,
        headers: {
          host: API_HOST,
          [header]: `Bearer ${admin}`,
          ...(method === 'DELETE' ? { 'content-length': '0' } : {}),
        },
        body: new Uint8Array(0),
      })
    ).status;
  const empty = new Uint8Array(0);
  const { createHash } = await import('node:crypto');
  const emptyHash = createHash('sha256').update(empty).digest('hex');
  return {
    deleteWorker: () => api('DELETE', script),
    workerStatus: () => api('GET', `${script}/settings`),
    listKeys: async (/** @type {string} */ bucket) =>
      s3
        .createS3ObjectStore(
          { origin: objectOrigin, bucket, region: 'auto', ...(await pair()) },
          { send, clock },
        )
        .list(''),
    deleteKey: async (/** @type {string} */ bucket, /** @type {string} */ key) => {
      // 带 `.` / `..` 段的键会被路径规范化改成别的键:不发,留给复核报残留
      if (!deletableKey(key)) throw new Error('cf-scene: key shape');
      const path = `/${bucket}/${sig.uriEncode(key, true)}`;
      const amzDate = sig.amzDateOf(clock.now());
      const headers = {
        host: new URL(objectOrigin).host,
        'x-amz-content-sha256': emptyHash,
        'x-amz-date': amzDate,
      };
      const signed = sig.authorizationHeader({
        method: 'DELETE',
        path,
        query: [],
        headers,
        payloadHash: emptyHash,
        amzDate,
        region: 'auto',
        service: 's3',
        ...(await pair()),
      });
      return (
        await send({
          method: 'DELETE',
          origin: objectOrigin,
          path,
          headers: { ...headers, [header]: signed },
          body: empty,
        })
      ).status;
    },
  };
}

const isMain = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  const dist = process.argv[2];
  if (dist === undefined || cfGate(process.env).kind !== 'on') {
    process.stderr.write('cf-scene: refused (usage or gate)\n');
    process.exitCode = 2;
  } else {
    try {
      const r = await cleanScene(await portsFrom(realpathSync(dist), process.env));
      process.stdout.write(
        `cf-scene: keys_left=${r.keysLeft ?? -1} worker_present=${String(r.workerPresent)}\n`,
      );
      process.exitCode = r.clean ? 0 : 1;
    } catch {
      // 错误原文可能带主机名(含账号标识):只给固定一行
      process.stderr.write('cf-scene: failed\n');
      process.exitCode = 1;
    }
  }
}
