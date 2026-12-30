/**
 * 来源主体声明(CONTRACT §29)的纯函数:形状、相等与「配置里有没有声明」。零 IO;各层(封存、验收记录、请求、判定)共用同一份形状规则。
 * 声明是**配置**,不是原文:它进请求时一律走规范 JSON,所以换行、引号与任何提示词样的文字都只是一个 JSON 字符串里的内容。
 */
import type { SourceSubject } from '../ports/types.js';
import { canonicalJson, jsonBytes } from './hash.js';

/** 主体键的序列化字节上限:绑定后的键(`k:` 前缀 + 键)不得超过 `MAX_KEY_BYTES`(256,`evidence/bind.ts`;相等由用例钉住)。 */
export const MAX_SUBJECT_KEY_BYTES = 254;
/** 实体类型名的序列化字节上限(= `MAX_ENTITY_TYPE_BYTES`)。 */
export const MAX_SUBJECT_TYPE_BYTES = 64;

/** 控制符、格式符(含双向控制与零宽)、行 / 段分隔符、孤立代理项:肉眼看不出或能改变显示次序的字符一律不收。 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export function isSubjectText(v: unknown, maxBytes: number): v is string {
  // MUTATION-ANCHOR: M-SUBJ-TEXT(去掉字符类检查 -> 带换行 / 零宽 / 双向控制符的主体键被收下)
  return typeof v === 'string' && v.trim() !== '' && !UNSAFE.test(v) && jsonBytes(v) <= maxBytes;
}

/** 严格形状:自有数据键恰为 `type` / `key`,两者都是合法文本。配置、清单读回、验收记录核对与来源标签都用它。 */
export function isSourceSubject(v: unknown): v is SourceSubject {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const own = Reflect.ownKeys(v);
  // MUTATION-ANCHOR: M-SUBJ-STRICT-KEYS(放宽键集 -> 多带一个键的声明被收下)
  if (own.length !== 2 || !own.includes('type') || !own.includes('key')) return false;
  // MUTATION-ANCHOR: M-SUBJ-OWN-DATA(改回直接读属性 -> 访问器被执行,不可枚举的键被收下)
  // 只读可枚举的数据属性:访问器不执行;不可枚举的键不会进规范 JSON,收下会让两份不同的声明比成相同
  const text = (name: 'type' | 'key', maxBytes: number): boolean => {
    const d = Reflect.getOwnPropertyDescriptor(v, name);
    return d !== undefined && d.enumerable === true && isSubjectText(d.value, maxBytes);
  };
  return text('type', MAX_SUBJECT_TYPE_BYTES) && text('key', MAX_SUBJECT_KEY_BYTES);
}

/** 两份声明是否相同(都没有也算相同)。 */
export function sameSubject(a: SourceSubject | undefined, b: SourceSubject | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * 本次构建要不要用「带主体声明」的提示词版本:任一来源声明了主体即是。由配置决定,不由单个请求决定——
 * 同一次构建只有一份系统提示词,计划、额度、登记与缓存键都按它算。
 */
export function declaresSubject(
  sources: ReadonlyArray<{ readonly subject?: SourceSubject | undefined }>,
): boolean {
  return sources.some((s) => s.subject !== undefined);
}
