import { ParseReject } from './errors.js';
import { decodeWithTable } from './bytes.js';

/** 严格 JSON 解析(RFC 8259 子集,自写,保留字节区间)。CONTRACT §4.3。 */

export type JNode =
  | { t: 'object'; start: number; end: number; members: JMember[] }
  | { t: 'array'; start: number; end: number; items: JNode[] }
  | { t: 'string'; start: number; end: number; value: string }
  | { t: 'number' | 'true' | 'false' | 'null'; start: number; end: number; raw: string };

export type JMember = { name: string; nameStart: number; nameEnd: number; value: JNode };

export const JSON_MAX_DEPTH = 64;

export type JsonDoc = { root: JNode; text: string; table: Uint32Array };

const NUM_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

export function parseJson(bytes: Uint8Array): JsonDoc {
  const { text, table } = decodeWithTable(bytes);
  const s = text;
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0;
  const ws = (): void => {
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const bad = (): never => {
    throw new ParseReject('json_syntax');
  };
  const parseString = (): { value: string; start: number; end: number } => {
    const start = i;
    i++; // 开引号
    let out = '';
    for (;;) {
      if (i >= s.length) return bad();
      const c = s.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return { value: out, start: table[start] as number, end: table[i] as number };
      }
      if (c < 0x20) return bad();
      if (c === 0x5c) {
        const e = s[i + 1];
        i += 2;
        switch (e) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = s.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return bad();
            const cu = parseInt(hex, 16);
            i += 4;
            if (cu >= 0xd800 && cu <= 0xdbff) {
              const hex2 = s.slice(i + 2, i + 6);
              if (s[i] === '\\' && s[i + 1] === 'u' && /^[0-9a-fA-F]{4}$/.test(hex2)) {
                const lo = parseInt(hex2, 16);
                if (lo >= 0xdc00 && lo <= 0xdfff) {
                  out += String.fromCharCode(cu, lo);
                  i += 6;
                  break;
                }
              }
              throw new ParseReject('json_lone_surrogate');
            }
            if (cu >= 0xdc00 && cu <= 0xdfff) throw new ParseReject('json_lone_surrogate');
            out += String.fromCharCode(cu);
            break;
          }
          default:
            return bad();
        }
        continue;
      }
      out += s[i];
      i++;
    }
  };
  const parseValue = (depth: number): JNode => {
    ws();
    if (i >= s.length) return bad();
    const c = s[i] as string;
    const start = i;
    if (c === '{' || c === '[') {
      if (depth + 1 > JSON_MAX_DEPTH) throw new ParseReject('json_too_deep');
      i++;
      if (c === '{') {
        const members: JMember[] = [];
        const seen = new Set<string>();
        ws();
        if (s[i] === '}') {
          i++;
          return { t: 'object', start: table[start] as number, end: table[i] as number, members };
        }
        for (;;) {
          ws();
          if (s[i] !== '"') return bad();
          const k = parseString();
          // MUTATION-ANCHOR: M-LOC-JSONDUP
          if (seen.has(k.value)) throw new ParseReject('json_duplicate_member');
          seen.add(k.value);
          ws();
          if (s[i] !== ':') return bad();
          i++;
          const v = parseValue(depth + 1);
          members.push({ name: k.value, nameStart: k.start, nameEnd: k.end, value: v });
          ws();
          if (s[i] === ',') {
            i++;
            continue;
          }
          if (s[i] === '}') {
            i++;
            return { t: 'object', start: table[start] as number, end: table[i] as number, members };
          }
          return bad();
        }
      }
      const items: JNode[] = [];
      ws();
      if (s[i] === ']') {
        i++;
        return { t: 'array', start: table[start] as number, end: table[i] as number, items };
      }
      for (;;) {
        items.push(parseValue(depth + 1));
        ws();
        if (s[i] === ',') {
          i++;
          continue;
        }
        if (s[i] === ']') {
          i++;
          return { t: 'array', start: table[start] as number, end: table[i] as number, items };
        }
        return bad();
      }
    }
    if (c === '"') {
      const r = parseString();
      return { t: 'string', start: r.start, end: r.end, value: r.value };
    }
    for (const lit of ['true', 'false', 'null'] as const) {
      if (s.startsWith(lit, i)) {
        i += lit.length;
        // 字面量后必须是分隔符,不允许 truex
        const nx = s[i];
        if (nx !== undefined && /[A-Za-z0-9_]/.test(nx)) return bad();
        return { t: lit, start: table[start] as number, end: table[i] as number, raw: lit };
      }
    }
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(s);
    if (!m) return bad();
    i += m[0].length;
    const nx = s[i];
    if (nx !== undefined && /[A-Za-z0-9_.+-]/.test(nx)) return bad(); // 前导零 / 1.5.2 / 0x 之类
    return { t: 'number', start: table[start] as number, end: table[i] as number, raw: m[0] };
  };
  const root = parseValue(0);
  ws();
  if (i < s.length) throw new ParseReject('json_trailing_content');
  return { root, text, table };
}

export function escapePointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}
export function unescapePointerSegment(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function resolvePointer(root: JNode, pointer: string): JNode | undefined {
  if (pointer === '') return root;
  if (!pointer.startsWith('/')) return undefined;
  let cur: JNode = root;
  for (const raw of pointer.slice(1).split('/')) {
    const seg = unescapePointerSegment(raw);
    if (cur.t === 'object') {
      const m = cur.members.find((x) => x.name === seg);
      if (!m) return undefined;
      cur = m.value;
    } else if (cur.t === 'array') {
      if (!/^(0|[1-9][0-9]*)$/.test(seg)) return undefined;
      const n = cur.items[Number(seg)];
      if (!n) return undefined;
      cur = n;
    } else return undefined;
  }
  return cur;
}

export type JsonRecord = { record_index: number; node: Extract<JNode, { t: 'object' }> };

/** 记录划分(§4.3):records_pointer 指数组;"" 且根为数组;根为对象且未配置 -> 单条记录。 */
export function jsonRecords(root: JNode, recordsPointer: string): JsonRecord[] {
  let target: JNode | undefined = root;
  if (recordsPointer !== '') {
    target = resolvePointer(root, recordsPointer);
    if (!target) throw new ParseReject('json_records_pointer_unresolved');
    if (target.t !== 'array') throw new ParseReject('json_records_not_array');
  }
  if (target.t === 'array') {
    return target.items.map((n, record_index) => {
      if (n.t !== 'object') throw new ParseReject('json_record_not_object');
      return { record_index, node: n };
    });
  }
  if (target.t === 'object') return [{ record_index: 0, node: target }];
  throw new ParseReject('json_record_not_object');
}

export type JsonLeaf = {
  pointer: string; // 相对记录根
  kind: 'string' | 'number' | 'boolean' | 'null';
  decoded: string;
  start: number; // 原始 token 字节区间(字符串含引号)
  end: number;
  /** null 与空字符串不可作证据。 */
  evidenceOk: boolean;
};

export function jsonLeaves(node: JNode, base = ''): JsonLeaf[] {
  const out: JsonLeaf[] = [];
  const rec = (n: JNode, ptr: string): void => {
    if (n.t === 'object') {
      for (const m of n.members) rec(m.value, ptr + '/' + escapePointerSegment(m.name));
    } else if (n.t === 'array') {
      n.items.forEach((x, idx) => rec(x, ptr + '/' + String(idx)));
    } else if (n.t === 'string') {
      out.push({
        pointer: ptr,
        kind: 'string',
        decoded: n.value,
        start: n.start,
        end: n.end,
        evidenceOk: n.value.length > 0,
      });
    } else if (n.t === 'null') {
      out.push({
        pointer: ptr,
        kind: 'null',
        decoded: 'null',
        start: n.start,
        end: n.end,
        evidenceOk: false,
      });
    } else {
      out.push({
        pointer: ptr,
        kind: n.t === 'number' ? 'number' : 'boolean',
        decoded: n.raw,
        start: n.start,
        end: n.end,
        evidenceOk: true,
      });
    }
  };
  rec(node, base);
  return out;
}

/** 全部成员名(含嵌套),供结构名扫描。 */
export function jsonMemberNames(node: JNode): string[] {
  const out: string[] = [];
  const rec = (n: JNode): void => {
    if (n.t === 'object') {
      for (const m of n.members) {
        out.push(m.name);
        rec(m.value);
      }
    } else if (n.t === 'array') n.items.forEach(rec);
  };
  rec(node);
  return out;
}
