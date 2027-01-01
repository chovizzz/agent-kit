/** `statedManifestOk` 提取共用结构校验之前的判定(冻结副本,只给差分属性用;不要随生产代码一起改)。 */
const FORMATS: readonly unknown[] = ['markdown', 'text', 'json', 'csv'];
const STATED_FORMATS: readonly unknown[] = ['markdown', 'text'];

export function statedManifestOkFrozen(m: { sources: unknown; files: unknown }): boolean {
  if (!Array.isArray(m.sources) || !Array.isArray(m.files)) return false;
  const formats = new Map<string, unknown>();
  for (const s of m.sources as unknown[]) {
    if (typeof s !== 'object' || s === null) return false;
    const o = s as { id?: unknown; format?: unknown; currency?: unknown };
    if (typeof o.id !== 'string' || formats.has(o.id)) return false;
    if (!FORMATS.includes(o.format)) return false;
    formats.set(o.id, o.format);
    if (o.currency === undefined) continue;
    if (o.currency !== 'stated') return false;
    if (!STATED_FORMATS.includes(o.format)) return false;
  }
  const paths = new Set<string>();
  return (m.files as unknown[]).every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const o = f as { path?: unknown; source_id?: unknown; format?: unknown };
    if (typeof o.path !== 'string' || paths.has(o.path)) return false;
    paths.add(o.path);
    return (
      typeof o.source_id === 'string' &&
      formats.has(o.source_id) &&
      formats.get(o.source_id) === o.format
    );
  });
}
