/**
 * 来源主体声明的封存与读取(CONTRACT §29):清单写法、键与版本的配对、读回核对、唯一读取点与重建时的漂移核对。
 * 写法照现行口径(`source/currency.ts`):只有声明了才出键;不声明的清单与本功能之前逐字节相同。
 */
import { KwError } from '../ports/errors.js';
import type { Manifest, SourceSubject } from '../ports/types.js';
import { isSourceSubject, sameSubject } from '../util/source-subject.js';
import { MANIFEST_VERSION_SUBJECT } from '../util/versions.js';

/** 封存写法:声明了才出键,只取两个字段。 */
export function sealedSubjectOf(subject: SourceSubject | undefined): { subject?: SourceSubject } {
  return subject === undefined ? {} : { subject: { type: subject.type, key: subject.key } };
}

/** 声明只许用在这两种格式:结构化记录的实体是记录本身,由代码或记录里的值决定。 */
export function subjectFitsFormat(format: unknown): boolean {
  return format === 'markdown' || format === 'text';
}

const carries = (s: unknown): boolean =>
  typeof s === 'object' && s !== null && (s as { subject?: unknown }).subject !== undefined;

/**
 * 一份清单(写出前或读回后)的主体核对:带 `subject` 键 <=> 版本 5;每个声明的形状与格式组合合法;版本 5 的文件路径以它的来源 id 开头。
 * 版本 5 而没有任何来源带键 = `manifest_shape`(与「版本不可读」同一原因);其余违反 = `subject_shape`。都不回退成「没有声明」。
 */
export function assertManifestSubjects(m: {
  kw_contract: unknown;
  sources: unknown;
  files: unknown;
}): void {
  const fail = (reason: string): never => {
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason });
  };
  const sources: unknown[] = Array.isArray(m.sources) ? m.sources : [];
  const keyed = sources.some(carries);
  // MUTATION-ANCHOR: M-SUBJ-PAIR-V5-NEEDS-KEY(去掉 -> 版本 5 不带声明的清单被当作可读)
  if (m.kw_contract === MANIFEST_VERSION_SUBJECT && !keyed) fail('manifest_shape');
  // MUTATION-ANCHOR: M-SUBJ-PAIR-OLD-NO-KEY(去掉 -> 旧版本带声明被读回,旧工具与新工具对同一清单的理解不同)
  if (m.kw_contract !== MANIFEST_VERSION_SUBJECT && keyed) fail('subject_shape');
  for (const s of sources) {
    if (!carries(s)) continue;
    const o = s as { subject: unknown; format?: unknown };
    // MUTATION-ANCHOR: M-SUBJ-SEALED-SHAPE(去掉 -> 清单里带换行或多余键的声明被读回并进请求)
    if (!isSourceSubject(o.subject) || !subjectFitsFormat(o.format)) fail('subject_shape');
  }
  if (m.kw_contract !== MANIFEST_VERSION_SUBJECT) return;
  // 逻辑路径总是 `<来源 id>/<相对路径>`,来源 id 不含斜线
  // MUTATION-ANCHOR: M-SUBJ-FILE-OWNER(去掉 -> 文件改挂到另一个同格式来源,正文带上别人的主体声明)
  const owned = (f: unknown): boolean => {
    const o = (f ?? {}) as { path?: unknown; source_id?: unknown };
    if (typeof o.path !== 'string') return false;
    const [id, ...rel] = o.path.split('/');
    return id === o.source_id && rel.join('/') !== '';
  };
  if (!Array.isArray(m.files) || !m.files.every(owned)) fail('subject_shape');
}

/** 主体声明的唯一读取点:只读清单里封存的值,**不读当前配置**。 */
export function subjectOf(manifest: Manifest, sourceId: string): SourceSubject | undefined {
  const src = manifest.sources.find((s) => s.id === sourceId);
  if (!src) throw new KwError('E_INTERNAL', { reason: 'unknown_source', source: sourceId });
  return src.subject;
}

/**
 * `--rebuild` 与真评测打开旧快照时:封存的声明必须与当前配置逐来源相同,不同即拒。
 * 提示词版本、运行计划与登记都由当前配置决定,而请求里的声明取自清单;两者不同就会用没有主体规则的提示词发带声明的请求,
 * 或者用没批过的计划。不像现行口径那样只计数。
 */
export function assertSubjectsCurrent(
  manifest: Manifest,
  cfgSources: ReadonlyArray<{ id: string; allowed?: boolean; subject?: SourceSubject }>,
): void {
  const drift = (): never => {
    throw new KwError('E_CONFIG', { path: 'rebuild', reason: 'subject_drift' });
  };
  for (const s of manifest.sources) {
    const c = cfgSources.find((x) => x.id === s.id);
    // MUTATION-ANCHOR: M-SUBJ-REBUILD-DRIFT(去掉 -> 改了配置里的主体后,旧快照照旧声明重建)
    if (!sameSubject(subjectOf(manifest, s.id), c?.subject)) drift();
  }
  // MUTATION-ANCHOR: M-SUBJ-REBUILD-NEW-SOURCE(去掉 -> 新增的带声明来源换掉提示词版本,旧快照的请求却没有声明)
  // 类别没获准的来源从不封存(配置只标 `allowed: false`),它不在清单里不算改动
  for (const c of cfgSources)
    if (
      c.allowed !== false &&
      c.subject !== undefined &&
      !manifest.sources.some((s) => s.id === c.id)
    )
      drift();
}
