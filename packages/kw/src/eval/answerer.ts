import type { FactRecord } from '../render/types.js';
import { KwError } from '../ports/errors.js';
import { factsMapOf, parseFactRecord } from '../util/facts-shape.js';
import { cpToUnit } from '../parse/bytes.js';
import { parseCsv } from '../parse/csv.js';
import { parseJson } from '../parse/json.js';
import { cpLength, decodeStrict } from '../util/hash.js';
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
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
type Span = { start: number; end: number };
const spanOf = (v: unknown): Span | null => {
  if (typeof v !== 'object' || v === null) return null;
  const { start, end } = v as { start?: unknown; end?: unknown };
  return isInt(start) && isInt(end) && start >= 0 && end > start ? { start, end } : null;
};

/**
 * json / csv 的原始 token(`value_span` 的字节)按格式还原为解码值(与绑定阶段 fieldDomain 的域同口径);
 * 不是该格式的合法单值 -> null。复用 parse/ 的解析器,不另写解码规则。
 */
function decodeToken(kind: 'json' | 'csv', token: Uint8Array): string | null {
  try {
    if (kind === 'json') {
      const root = parseJson(token).root;
      if (root.t === 'string') return root.value;
      return root.t === 'object' || root.t === 'array' ? null : root.raw;
    }
    if (token[0] !== 0x22) return decodeStrict(token);
    // 引号字段:交给 CSV 解析器还原 `""`;分隔符取一个不可能出现在引号之外的字符(整段只含这一个字段)
    const rows = parseCsv(token, '\u0001').rows;
    const f = rows.length === 1 ? rows[0] : undefined;
    return f !== undefined && f.length === 1 ? (f[0] as { value: string }).value : null;
  } catch {
    return null;
  }
}

/**
 * 引文区间重解析:区间内必须含声明值。
 * md:字节区间解码;json / csv:先把 `value_span` 的原始 token 按格式解码,再取 `dec`(解码值上的 code point 区间)。
 * 子串语义不变(§13.4),只修「原始 token 与解码值不同域」的误拒 / 误过。locator 形状不符一律不成立。
 */
export async function citationHolds(
  ev: Record<string, unknown>,
  value: string,
  bytes: SnapshotBytes,
): Promise<boolean> {
  const file = ev['file'];
  const loc = ev['locator'];
  if (typeof file !== 'string' || typeof loc !== 'object' || loc === null) return false;
  const l = loc as Record<string, unknown>;
  const kind = l['kind'];
  if (kind !== 'md' && kind !== 'json' && kind !== 'csv') return false;
  const span = kind === 'md' ? spanOf(l) : spanOf(l['value_span']);
  if (span === null) return false;
  const b = await bytes(file);
  if (b === null || span.end > b.length) return false;
  const raw = b.subarray(span.start, span.end);
  if (kind === 'md') return dec.decode(raw).includes(value);
  const dr = spanOf(l['dec']);
  const decoded = decodeToken(kind, raw);
  if (dr === null || decoded === null || dr.end > cpLength(decoded)) return false;
  // MUTATION-ANCHOR: M-CITE-DECODED
  const quote = decoded.slice(cpToUnit(decoded, dr.start), cpToUnit(decoded, dr.end));
  return quote.includes(value);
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
  return (await answerWithEvidence(view, q, bytes)).actual;
}

/** 同 `answerFromWiki`,另返回答案所依的原始证据记录(KW4:判分侧据此独立重解析,不信 `citationOk` 自报)。 */
export async function answerWithEvidence(
  view: WikiView,
  q: Question,
  bytes: SnapshotBytes,
): Promise<{ actual: Actual; evidence: ReadonlyArray<Record<string, unknown>> }> {
  const none = (actual: Actual): { actual: Actual; evidence: [] } => ({ actual, evidence: [] });
  const fk = q.expect.fact_key === undefined ? null : parseFactKey(q.expect.fact_key);
  if (fk === null) return none({ kind: 'refuse', factPresent: false });
  const idx = parseFactsIndex((await view.readPage('facts.json')).text);
  const want = `k:${normalizeKey(fk.key)}`;
  const ids = Object.keys(idx.facts)
    .filter((id) => {
      const f = idx.facts[id] as FactRecord;
      return f.entity.type === fk.type && f.entity.key === want && f.attribute === fk.attr;
    })
    .sort();
  const id = ids[0];
  if (id === undefined) return none({ kind: 'refuse', factPresent: false });
  const rec = await view.readFact(id);
  if (rec.outcome === 'conflict') return none({ kind: 'conflict', factPresent: true });
  const cur = rec.outcome === 'current' ? rec.rows.find((r) => r.status === 'current') : undefined;
  if (cur === undefined) return none({ kind: 'refuse', factPresent: true });
  let ok = cur.evidence.length > 0;
  for (const ev of cur.evidence) ok = ok && (await citationHolds(ev, cur.value, bytes));
  return {
    actual: { kind: 'answer', value: cur.value, citationOk: ok, factPresent: true },
    evidence: cur.evidence as unknown as ReadonlyArray<Record<string, unknown>>,
  };
}
