/**
 * 查询 Worker 的部署绑定名(CONTRACT §20.15 第 7 条与 §20.21 第 5 条,6b3-5 定稿)。`setup cloudflare` 按这份写绑定,
 * `worker/index.ts` 按这份读部署环境:两边同一个来源,改名只改这里。值是名字,不是任何凭证。
 */
export const WORKER_BINDING_NAMES = Object.freeze({
  project: 'KW_PROJECT',
  corpusClass: 'KW_CORPUS_CLASS',
  endpoint: 'KW_OBJECT_ENDPOINT',
  bucket: 'KW_BUCKET',
  readId: 'KW_READ_ID',
  readValue: 'KW_READ_VALUE',
  /** 打包产物与四个纯文本绑定的摘要(`setup` 据此判断是否要重新上传;Worker 不读它)。 */
  deploy: 'KW_DEPLOY_SHA256',
  /** 平台限速绑定(§20.24):Worker 每个通过基础鉴权的请求调用一次它的 `limit({key})`。 */
  rateLimit: 'KW_RATE_LIMIT',
});

/**
 * 平台限速绑定的取值(§20.24 第 5 条):一个窗口 `period` 秒内每个 key 至多 `limit` 次。平台按机房近似计数,
 * 不是全局配额。`period` 只能是 10 或 60。
 */
export const WORKER_RATE_LIMIT = Object.freeze({ limit: 30, period: 10 });
