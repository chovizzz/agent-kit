/**
 * 端点规范化(CONTRACT §16.2,KW2 裁定 9):审批绑定 = origin + base_path。
 * 同一个函数同时服务审批比较、发送凭证的 MAC、线上请求路径、缓存键——四处不得各写一套。
 * 纯函数,零依赖;有歧义的输入一律拒绝(返回 null),不做「尽力修正」。
 */

// 路径允许字符:RFC 3986 pchar 去掉百分号(转义有歧义,一律拒)。
const PATH_OK = /^[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/;
// 控制字符 / 空白 / 非 ASCII 一律拒(IDN、不可见字符都可能让两个字符串指向同一处)。
const BAD_CHAR = /[\u0000- \u007f-￿]/;

export type SplitEndpoint = {
  scheme: 'http' | 'https';
  /** 主机名;IPv6 不带方括号。 */
  hostname: string;
  port: number;
  /** scheme://host:port(IPv6 带方括号)。 */
  origin: string;
  /** 规范化路径:无路径 = '';否则以 '/' 开头、无尾斜杠。 */
  basePath: string;
};

/**
 * 规范化:`scheme://host:port` + 可选 base_path。小写 scheme / host,补全缺省端口;路径区分大小写、去掉**一个**尾斜杠、
 * 根路径等同无路径。主机必须是字面规范形(缩写 / 十六进制 / 整数 / 百分号 / 前导零 / 非规范 IPv6 -> null)。含 userinfo / query / fragment / 百分号 / 反斜杠 / 双斜杠 / 点段 / 非 ASCII / 空白 -> null。
 * `file:` / `none:` 原样(小写,夹具用,不可连接)。
 */
export function normalizeEndpoint(endpoint: string): string | null {
  if (typeof endpoint !== 'string') return null;
  const raw = endpoint; // 不 trim:首尾空白 / 换行是歧义输入,一律拒(调用方给的值须已规范)
  const low = raw.toLowerCase();
  // `cli:claude` = claude-cli 的审批目的地标记(不可连接;不是 URL,splitEndpoint 对它返回 null)
  if (low === 'file:' || low === 'none:' || low === 'cli:claude') return low;
  if (BAD_CHAR.test(raw)) return null;
  const m = /^(https?):\/\/([^/?#\\]*)(.*)$/i.exec(raw);
  if (m === null) return null;
  const scheme = (m[1] as string).toLowerCase();
  const authority = m[2] as string;
  const rest = m[3] as string;
  if (authority === '' || authority.includes('@')) return null;
  let u: URL;
  try {
    u = new URL(`${scheme}://${authority}`);
  } catch {
    return null;
  }
  if (u.username !== '' || u.password !== '' || u.hostname === '') return null;
  // 原始主机必须与解析器给出的主机逐字相同(忽略大小写):解析器会解码百分号转义、把 127.1 / 十六进制 / 整数 / 前导零写法
  // 改写成规范 IPv4、压缩 IPv6;这些写法一律拒,审批与回环判定只看字面
  // MUTATION-ANCHOR: M-ENDPOINT-AUTHORITY-LITERAL
  if (authority.replace(/:\d*$/, '').toLowerCase() !== u.hostname) return null;
  // 端口 0 不是合法目的端口:Node 的 http(s).request 会把 0 当缺省回落到 80 / 443(审批绑定与实际连接不一致),一律拒
  // MUTATION-ANCHOR: M-ENDPOINT-PORT0
  if (u.port === '0') return null;
  const port = u.port !== '' ? u.port : scheme === 'https' ? '443' : '80';
  let path = '';
  if (rest !== '') {
    if (!rest.startsWith('/')) return null; // 以 ? / # 开头的 query / fragment
    if (!PATH_OK.test(rest) || rest.includes('//')) return null;
    for (const seg of rest.split('/')) if (seg === '.' || seg === '..') return null;
    path = rest.endsWith('/') ? rest.slice(0, -1) : rest;
  }
  return `${scheme}://${u.hostname}:${port}${path}`;
}

/** 把端点拆成 origin 与 base_path(先规范化)。`none:` / `file:` / 不可规范化 -> null。 */
export function splitEndpoint(endpoint: string): SplitEndpoint | null {
  const n = normalizeEndpoint(endpoint);
  if (n === null) return null;
  const m = /^(https?):\/\/(\[[^\]]+\]|[^:/]+):(\d+)(\/.*)?$/.exec(n);
  if (m === null) return null;
  const host = m[2] as string;
  const port = Number(m[3]);
  return {
    scheme: m[1] as 'http' | 'https',
    hostname: host.startsWith('[') ? host.slice(1, -1) : host,
    port,
    origin: `${m[1]}://${host}:${port}`,
    basePath: m[4] ?? '',
  };
}

/**
 * 回环判定:只认 IP 字面量(严格点分十进制 127.x.x.x、`::1`)。`localhost`、缩写(127.1)、十六进制 / 整数形式、
 * IPv4 映射的 IPv6 一律按**非回环**(fail-closed:不做 DNS,不猜别名)。
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (h.toLowerCase() === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m === null) return false;
  const octets = m.slice(1).map((x) => x);
  for (const o of octets) {
    if (o.length > 1 && o.startsWith('0')) return false; // 前导零有进制歧义
    if (Number(o) > 255) return false;
  }
  return octets[0] === '127';
}

const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SSH_SCHEME = 'ssh://';
const SSH_DIR = /^\/[A-Za-z0-9._/-]*$/;

/**
 * KW6 §20.9:存放审批(`purpose: storage`)的目的地规范化,**只给存放审批比较用**。
 * 只认两种形状:`ssh://<主机>[:<端口>]<绝对目录>`(端口缺省 22;主机字符集同 §20.5,小写;目录字符集 `[A-Za-z0-9._/-]`,
 * 无 `//`、无 `.` / `..` 段、不是根,去掉一个尾斜杠)与对象存储的 `https` origin 加 `/<桶>`(其余规则同 `normalizeEndpoint`)。
 * `normalizeEndpoint` / `splitEndpoint` 对 `ssh://` 仍返回 null:HTTP 传输端对它一律不可连接。
 */
export function normalizeStorageEndpoint(endpoint: string): string | null {
  if (typeof endpoint !== 'string') return null;
  if (endpoint.slice(0, SSH_SCHEME.length).toLowerCase() === SSH_SCHEME) {
    const rest = endpoint.slice(SSH_SCHEME.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const authority = rest.slice(0, slash);
    let dir = rest.slice(slash);
    const colon = authority.indexOf(':');
    const host = colon < 0 ? authority : authority.slice(0, colon);
    const portText = colon < 0 ? '22' : authority.slice(colon + 1);
    // MUTATION-ANCHOR: M-RS-SSH-DEST-SHAPE
    if (!SSH_HOST.test(host) || !/^[1-9]\d{0,4}$/.test(portText) || Number(portText) > 65535)
      return null;
    if (!SSH_DIR.test(dir) || dir.includes('//')) return null;
    if (dir.length > 1 && dir.endsWith('/')) dir = dir.slice(0, -1);
    if (dir === '/') return null;
    for (const seg of dir.split('/').slice(1)) if (seg === '.' || seg === '..') return null;
    return `${SSH_SCHEME}${host.toLowerCase()}:${portText}${dir}`;
  }
  const n = normalizeEndpoint(endpoint);
  if (n === null || !n.startsWith('https://')) return null;
  const s = splitEndpoint(n);
  if (s === null || !/^\/[^/]+$/.test(s.basePath)) return null;
  return n;
}

/**
 * 对象存储目标身份(KW6 §20.9 / §20.15):`cloudflare:` 加 `normalizeStorageEndpoint(origin/桶)`。发布方与只读 Worker
 * 共用这一个推导,同一 origin 加桶名逐字节同值,owner / 证明的绑定不会错配。不可规范化 -> null。
 */
export function cloudflareTargetId(origin: string, bucket: string): string | null {
  const n = normalizeStorageEndpoint(`${origin}/${bucket}`);
  // MUTATION-ANCHOR: M-WK-TARGET-ID-SHARED
  return n === null ? null : `cloudflare:${n}`;
}
