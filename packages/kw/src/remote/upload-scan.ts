/**
 * 上传前扫描与 `ScannedUploadSet`(CONTRACT §20.13 第 6 条 / §20.13a 第 7–9 条)。
 *
 * - 扫描对象 = 将要上传的同一批内存字节(先复制一份,扫描、摘要、签发、上传都用这份副本)+ 每个相对路径名 + 项目名;
 *   规则档 `words+builtin`;词源 = §19.6 现取的四类 + 发布进程持有的后端发布凭证值(`credentialSources`)。
 * - 植入自测:本次新生成的合成标记分别植入独立探针缓冲区与探针路径名(不上传),两处都须报出,否则 `selftest_failed`。
 * - 覆盖对账:扫描到的 `(路径, sha256)` 集合与上传集合精确相等,否则 `coverage_mismatch`。
 * - 通过才签发:签发物就是一个冻结的版本对象,按对象身份登记在本模块私有表里,绑定目标身份、`release_sha256`、逐文件摘要与扫描器版本。
 *   不跨进程、不持久化。真语料类别的目标经 `guardRealTarget` 包装后,`writePrefix` 只收它(伪造 / 复制 / 换目标 / 换字节 -> `E_INTERNAL`)。
 */
import { KwError } from '../ports/errors.js';
import type { RenderedRelease } from '../ports/release.js';
import type { RemotePublishTarget } from '../ports/remote.js';
import type { SecretSource } from '../ports/wire.js';
import { scanMemory, type MemoryHit } from '../leakscan/scan.js';
import { LEAK_RULES_VERSION, leakFail } from '../leakscan/types.js';
import { loadWordSources, type LoadWordSourcesOptions } from '../leakscan/words.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

/** 扫描器版本(签发物绑定它;换规则表即换版本)。 */
export const UPLOAD_SCANNER_VERSION = `upload-v1+rules-v${LEAK_RULES_VERSION}`;

/** 上传扫描的命中:只含封闭枚举与摘要(§20.13 第 9 条:`channel_id` 固定为 `upload_set`)。 */
export type UploadHit = {
  readonly channel_id: 'upload_set';
  readonly rule_id: string;
  readonly offset: number;
  readonly path_sha256_16: string;
};

type Binding = {
  readonly targetId: string;
  readonly release_sha256: string;
  readonly files: ReadonlyMap<string, string>;
  readonly scanner: string;
};
const ISSUED = new WeakMap<object, Binding>();

declare const scannedBrand: unique symbol;
/** 签发物:`release` 就是唯一可交给真语料目标写入的版本对象(冻结;按对象身份登记)。 */
export type ScannedUploadSet = {
  readonly [scannedBrand]: true;
  readonly release: RenderedRelease;
  readonly scanner_version: string;
};

export type UploadScanInput = {
  /** §19.6 的四类词源(样本文件、模型 key、端点);合成标记与凭证由本模块追加。 */
  readonly words: Omit<LoadWordSourcesOptions, 'markers' | 'credentialSources'>;
  /** 发布进程持有的后端发布凭证值(至少一个;任一取不到 -> `words_missing`)。 */
  readonly credentialSources: readonly SecretSource[];
  /** 新的 32 位小写十六进制(本次自测标记的随机部分)。 */
  readonly probeId: () => string;
  readonly targetId: string;
  readonly project: string;
  readonly release: RenderedRelease;
};

export type UploadScanOutcome =
  | { readonly kind: 'clean'; readonly set: ScannedUploadSet }
  | { readonly kind: 'hit'; readonly hits: readonly UploadHit[] };

const HEX32 = /^[0-9a-f]{32}$/;

/** 版本清单的深冻结副本(规范 JSON 往返,不含函数 / 原型)。 */
function frozenCopy(rel: RenderedRelease['release']): RenderedRelease['release'] {
  const freeze = (x: unknown): unknown => {
    if (typeof x === 'object' && x !== null) {
      for (const v of Object.values(x)) freeze(v);
      Object.freeze(x);
    }
    return x;
  };
  return freeze(JSON.parse(canonicalJson(rel))) as RenderedRelease['release'];
}

function hitOf(h: MemoryHit, names: readonly string[], labels: readonly string[]): UploadHit {
  const text = h.where === 'label' ? labels[h.index] : names[h.index];
  return Object.freeze({
    channel_id: 'upload_set',
    rule_id: h.rule_id,
    offset: h.offset,
    path_sha256_16: sha256Hex(text ?? '').slice(0, 16),
  });
}

/**
 * 跑上传前扫描。读取或词源故障 -> 抛 `E_LEAK_SCAN_FAILED{reason}`(可修复后对同一 pending 重跑);命中 -> `{kind:'hit'}`
 * (作废记录由调用方写);通过 -> 签发 `ScannedUploadSet`。
 */
export async function scanUploadSet(i: UploadScanInput): Promise<UploadScanOutcome> {
  // 入参一次性快照:名字与字节都取副本(之后只用副本)
  const rel = i.release.release;
  const files = i.release.files.map((f) => ({ path: f.path, bytes: Uint8Array.from(f.bytes) }));
  const project = i.project;
  const targetId = i.targetId;
  const pid = i.probeId();
  if (typeof pid !== 'string' || !HEX32.test(pid)) throw leakFail('internal');
  const marker = `kwup${pid}`;
  if (!Array.isArray(i.credentialSources) || i.credentialSources.length === 0)
    throw leakFail('words_missing');
  const vocab = await loadWordSources({
    ...i.words,
    markers: [marker],
    credentialSources: i.credentialSources,
  });
  try {
    // 植入自测:探针缓冲区与探针路径名各一个,不上传;两处都必须报出
    const probe = scanMemory({
      vocab,
      items: [
        { name: 'probe/content.txt', bytes: new TextEncoder().encode(`x ${marker} y`) },
        { name: `probe/${marker}.txt`, bytes: new TextEncoder().encode('clean') },
      ],
    });
    // MUTATION-ANCHOR: M-RC-SCAN-SELFTEST(探针内容与探针路径名都必须被报出;漏报即 selftest_failed,不签发)
    const contentSeen = probe.hits.some((h) => h.where === 'content' && h.index === 0);
    const nameSeen = probe.hits.some((h) => h.where === 'name' && h.index === 1);
    if (!contentSeen || !nameSeen) throw leakFail('selftest_failed', 'missed');

    const names = files.map((f) => f.path);
    const labels = [project];
    const r = scanMemory({
      vocab,
      items: files.map((f) => ({ name: f.path, bytes: f.bytes })),
      labels,
    });
    // 覆盖对账:扫到的 (路径, 摘要) 与上传集合(RELEASE.json.files + RELEASE.json)精确相等
    const want = new Map<string, string>();
    for (const e of rel.files) want.set(e.path, e.sha256);
    const relFile = files.find((f) => f.path === 'RELEASE.json');
    if (relFile !== undefined) want.set('RELEASE.json', sha256Hex(relFile.bytes));
    const got = new Map(r.scanned.map((x) => [x.name, x.sha256] as const));
    // MUTATION-ANCHOR: M-RC-SCAN-COVER(覆盖对账:扫描集合与上传集合多 / 少 / 摘要不同都拒)
    if (
      relFile === undefined ||
      got.size !== r.scanned.length ||
      got.size !== want.size ||
      [...want].some(([p, h]) => got.get(p) !== h)
    )
      throw leakFail('coverage_mismatch');
    // MUTATION-ANCHOR: M-RC-SCAN-BEFORE-WRITE(命中即不签发:调用方拿不到可写入的版本对象)
    if (r.hits.length > 0)
      return Object.freeze({ kind: 'hit', hits: r.hits.map((h) => hitOf(h, names, labels)) });
    const release: RenderedRelease = Object.freeze({
      files: Object.freeze(files.map((f) => Object.freeze({ path: f.path, bytes: f.bytes }))),
      release: frozenCopy(rel),
      notes: Object.freeze({ ...i.release.notes }),
      factPages: new Map(i.release.factPages),
    }) as RenderedRelease;
    ISSUED.set(release, {
      targetId,
      release_sha256: rel.release_sha256,
      files: got,
      scanner: UPLOAD_SCANNER_VERSION,
    });
    const set = Object.freeze({ release, scanner_version: UPLOAD_SCANNER_VERSION });
    return Object.freeze({ kind: 'clean', set: set as unknown as ScannedUploadSet });
  } finally {
    vocab.dispose();
  }
}

/** 按对象身份核签发物;返回绑定。查不到 / 换目标 / 换版本 / 字节被改 -> `E_INTERNAL{upload_set_cap}`。 */
function redeem(targetId: string, release: unknown): Binding {
  const cap = (): KwError => new KwError('E_INTERNAL', { reason: 'upload_set_cap' });
  const b = typeof release === 'object' && release !== null ? ISSUED.get(release) : undefined;
  // MUTATION-ANCHOR: M-RC-SCAN-CAP(只认本模块签发的同一对象;伪造 / 展开复制 / 换目标 -> E_INTERNAL,零写入)
  if (b === undefined || b.targetId !== targetId) throw cap();
  const r = release as RenderedRelease;
  if (r.release.release_sha256 !== b.release_sha256 || r.files.length !== b.files.size) throw cap();
  for (const f of r.files) if (b.files.get(f.path) !== sha256Hex(f.bytes)) throw cap();
  return b;
}

/**
 * 真语料类别的目标包装(由远端公共编排在组装发布者时套上):
 *  - `writePrefix` 只收签发物(见 `redeem`);
 *  - 交给后端的待写文件序列在交出每一个对象之前核一次 `storage` 审批(§20.13 第 4 条),到期即抛,之后零写。
 *    残余:后端须按序取用该序列,不得先整体复制再写(ssh / 对象存储实现按此约定)。
 */
export function guardRealTarget<D>(
  inner: RemotePublishTarget<D>,
  approval: () => void,
): RemotePublishTarget<D> {
  return {
    targetId: inner.targetId,
    repair: () => inner.repair(),
    verify: (id, expected) => inner.verify(id, expected),
    pointer: inner.pointer,
    async writePrefix(release) {
      redeem(inner.targetId, release);
      const checked = new Set<number>();
      const files = new Proxy(release.files, {
        get(t, prop, recv) {
          if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
            const k = Number(prop);
            if (k < t.length && !checked.has(k)) {
              // MUTATION-ANCHOR: M-RC-APPR-EACH-WRITE(每个对象交给后端之前核一次审批;到期即停,之后零写)
              approval();
              checked.add(k);
            }
          }
          return Reflect.get(t, prop, recv) as unknown;
        },
      });
      await inner.writePrefix({ ...release, files });
    },
  };
}
