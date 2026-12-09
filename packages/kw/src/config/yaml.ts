import { isAlias, parseDocument, visit } from 'yaml';
import { KwError } from '../ports/errors.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * kw.yaml 的严格解析(CONTRACT §1):YAML 1.2 core schema;禁止锚点 / 别名 / 合并键 / 自定义标签;
 * 重复键拒绝;单文档;顶层必须是映射。错误只带 code 与原因类别,不带原文。
 */
export function parseStrictYaml(text: string): Record<string, unknown> {
  const doc = parseDocument(text, {
    version: '1.2',
    schema: 'core',
    uniqueKeys: true,
    merge: false,
    strict: true,
  });
  if (doc.errors.length > 0) {
    const codes = doc.errors.map((e) => e.code);
    if (codes.includes('DUPLICATE_KEY')) throw new KwError('E_CONFIG', { reason: 'duplicate_key' });
    if (
      codes.some((c) => c === 'ALIAS_PROPS' || c === 'BAD_ALIAS' || c === 'RESOURCE_EXHAUSTION')
    ) {
      throw new KwError('E_CONFIG_YAML_FEATURE', { reason: 'alias' });
    }
    throw new KwError('E_CONFIG', { reason: 'yaml_syntax' });
  }
  let feature: string | null = null;
  visit(doc, {
    Alias() {
      feature = 'alias';
    },
    Node(_k, node) {
      if (isAlias(node)) return;
      if ('anchor' in node && node.anchor) feature = 'anchor';
      if ('tag' in node && node.tag) feature = 'tag';
    },
    Pair(_k, pair) {
      const key = pair.key as { value?: unknown } | null;
      if (key && key.value === '<<') feature = 'merge_key';
      if (key && typeof key.value === 'string' && FORBIDDEN_KEYS.has(key.value))
        feature = 'forbidden_key';
    },
  });
  if (feature !== null) throw new KwError('E_CONFIG_YAML_FEATURE', { reason: feature });
  const js: unknown = doc.toJS({ maxAliasCount: 0 });
  if (typeof js !== 'object' || js === null || Array.isArray(js)) {
    throw new KwError('E_CONFIG', { reason: 'top_level_not_map' });
  }
  return js as Record<string, unknown>;
}
