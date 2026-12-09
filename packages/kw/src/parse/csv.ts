import { ParseReject } from './errors.js';
import { decodeWithTable } from './bytes.js';

/** 严格 CSV 解析(RFC 4180 子集,自写,保留字节区间)。CONTRACT §4.4。 */

export type CsvField = { start: number; end: number; value: string };
export type CsvDoc = { rows: CsvField[][]; text: string; table: Uint32Array };

export function parseCsv(bytes: Uint8Array, delimiter: string): CsvDoc {
  const { text, table } = decodeWithTable(bytes);
  const s = text;
  const n = s.length;
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0;
  const rows: CsvField[][] = [];
  let sawLf = false;
  let sawCrlf = false;
  while (i < n) {
    const fields: CsvField[] = [];
    for (;;) {
      const start = i;
      let value: string;
      if (s[i] === '"') {
        i++;
        value = '';
        for (;;) {
          if (i >= n) throw new ParseReject('csv_unterminated_quote');
          const c = s[i] as string;
          if (c === '"') {
            if (s[i + 1] === '"') {
              value += '"';
              i += 2;
            } else {
              i++;
              break;
            }
          } else {
            value += c;
            i++;
          }
        }
        if (i < n) {
          const c = s[i] as string;
          if (c !== delimiter && c !== '\n' && c !== '\r')
            throw new ParseReject('csv_quote_garbage');
        }
      } else {
        while (i < n) {
          const c = s[i] as string;
          if (c === delimiter || c === '\n' || c === '\r') break;
          if (c === '"') throw new ParseReject('csv_quote_in_unquoted');
          i++;
        }
        value = s.slice(start, i);
      }
      fields.push({ start: table[start] as number, end: table[i] as number, value });
      if (i >= n) break;
      const c = s[i] as string;
      if (c === delimiter) {
        i++;
        continue;
      }
      if (c === '\r') {
        if (s[i + 1] !== '\n') throw new ParseReject('csv_bare_cr');
        sawCrlf = true;
        i += 2;
        break;
      }
      // c === '\n'
      sawLf = true;
      i++;
      break;
    }
    rows.push(fields);
    if (sawLf && sawCrlf) throw new ParseReject('csv_mixed_eol');
  }
  return { rows, text, table };
}

export type CsvTable = {
  header: CsvField[] | null;
  records: Array<{ record_index: number; fields: CsvField[] }>;
  columns: number;
};

/** 表头与记录划分(§4.4):重复 / 空列名、行宽不一致都拒收。 */
export function csvTable(doc: CsvDoc, hasHeader: boolean): CsvTable {
  const rows = doc.rows;
  if (rows.length === 0) return { header: null, records: [], columns: 0 };
  let header: CsvField[] | null = null;
  let body = rows;
  const first = rows[0] as CsvField[];
  const columns = first.length;
  if (hasHeader) {
    // MUTATION-ANCHOR: M-LOC-HEADER
    header = first;
    body = rows.slice(1);
    const names = new Set<string>();
    for (const h of header) {
      if (h.value.length === 0) throw new ParseReject('csv_empty_header');
      // MUTATION-ANCHOR: M-LOC-DUPHEADER
      if (names.has(h.value)) throw new ParseReject('csv_duplicate_header');
      names.add(h.value);
    }
  }
  // MUTATION-ANCHOR: M-LOC-MULTILINE
  const records = body.map((fields, record_index) => {
    if (fields.length !== columns) throw new ParseReject('csv_ragged_row');
    return { record_index, fields };
  });
  return { header, records, columns };
}
