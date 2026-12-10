import type { FactRecord } from '../render/types.js';
import { KwError } from '../ports/errors.js';
import { factsMapOf, parseFactRecord } from '../util/facts-shape.js';
import { normalizeKey } from '../util/norm.js';
import type { Actual, Question } from './classify.js';

/** 答题器只看到 wiki 的这两个动作(`ReleaseHandle` 的子集;测试注入篡改视图)。 */
export interface WikiView {
  readPage(logical_id: string): Promise<{ text: string }>;
  readFact(fact_id: string): Promise<FactRecord>;
}

/** 取证据所在的冻结文件字节(由装配处提供;取不到 -> null,引用判为不成立)。 */
export type SnapshotBytes = (file: string) => Promise<Uint8Array | null>;

export type CountingView = { view: WikiView; chars(): number };

/** 计数读取字符数的包装器(含 facts.json 索引、页面与事实;§13.4)。 */
export function countingView(inner: WikiView): CountingView {
  let n = 0;
  return {
    view: {
      async readPage(id) {
        const r = await inner.readPage(id);
        n += r.text.length;
        return r;
      },
      async readFact(id) {
        const r = await inner.readFact(id);
        n += JSON.stringify(r).length;
        return r;
      },
    },
    chars: () => n,
  };
}

type FactsIndex = { facts: Record<string, FactRecord> };

/** 答题器与 Reader 共用同一份形状校验(KW1h R4#5):索引 / 记录形状不符 -> E_RELEASE_TAMPERED,不当 TypeError 崩溃。 */
function parseFactsIndex(text: string): FactsIndex {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new KwError('E_RELEASE_TAMPERED', { reason: 'facts_json_unparsable' });
  }
  const raw = factsMapOf((j as { facts?: unknown } | null)?.facts);
  const facts: Record<string, FactRecord> = {};
  for (const [k, v] of Object.entries(raw)) facts[k] = parseFactRecord(v);
  return { facts };
}

function parseFactKey(k: string): { type: string; key: string; attr: string } | null {
  const parts = k.split('/');
  return parts.length === 3
    ? { type: parts[0] as string, key: parts[1] as string, attr: parts[2] as string }
    : null;
}

const dec = new TextDecoder();

/** 引文区间重解析:区间内必须含声明值(md:字节区间;json/csv:原始 token 区间)。 */
async function citationHolds(
  ev: Record<string, unknown>,
  value: string,
  bytes: SnapshotBytes,
): Promise<boolean> {
  const file = ev['file'];
  const loc = ev['locator'] as
    | { kind?: string; start?: number; end?: number; value_span?: { start: number; end: number } }
    | undefined;
  if (typeof file !== 'string' || loc === undefined) return false;
  const b = await bytes(file);
  if (b === null) return false;
  const span = loc.kind === 'md' ? { start: loc.start, end: loc.end } : loc.value_span;
  if (span === undefined || span.start === undefined || span.end === undefined) return false;
  if (!(span.start >= 0 && span.end > span.start && span.end <= b.length)) return false;
  return dec.decode(b.subarray(span.start, span.end)).includes(value);
}

/**
 * 确定性答题器(不是模型):按 `fact_key`(`<type>/<显示键>/<attribute>`)查 facts.json,
 * 取到事实后经 `readFact` 读记录,按行状态产出 answer | refuse | conflict。
 */
export async function answerFromWiki(
  view: WikiView,
  q: Question,
  bytes: SnapshotBytes,
): Promise<Actual> {
  const fk = q.expect.fact_key === undefined ? null : parseFactKey(q.expect.fact_key);
  if (fk === null) return { kind: 'refuse', factPresent: false };
  const idx = parseFactsIndex((await view.readPage('facts.json')).text);
  const want = `k:${normalizeKey(fk.key)}`;
  const ids = Object.keys(idx.facts)
    .filter((id) => {
      const f = idx.facts[id] as FactRecord;
      return f.entity.type === fk.type && f.entity.key === want && f.attribute === fk.attr;
    })
    .sort();
  const id = ids[0];
  if (id === undefined) return { kind: 'refuse', factPresent: false };
  const rec = await view.readFact(id);
  if (rec.outcome === 'conflict') return { kind: 'conflict', factPresent: true };
  const cur = rec.outcome === 'current' ? rec.rows.find((r) => r.status === 'current') : undefined;
  if (cur === undefined) return { kind: 'refuse', factPresent: true };
  let ok = cur.evidence.length > 0;
  for (const ev of cur.evidence) ok = ok && (await citationHolds(ev, cur.value, bytes));
  return { kind: 'answer', value: cur.value, citationOk: ok, factPresent: true };
}
