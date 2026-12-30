import type { ValidatedSource } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type { Chunk, FileRejection, Format, SourceSubject } from '../ports/types.js';
import { ParseReject } from '../parse/errors.js';
import { decodeWithTable } from '../parse/bytes.js';
import { parseParamsOf } from '../source/parse-params.js';
import { verifySnapshot } from '../source/snapshot.js';
import { subjectOf } from '../source/subject.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { mdBlocks } from './markdown.js';
import { packRecords, parseStructured } from './structured.js';
import type { StructCfg } from './structured.js';

export type ChunkSourceCfg = Pick<
  ValidatedSource,
  'id' | 'format' | 'duplicate_key' | 'csv' | 'json'
>;

export interface Chunker {
  chunk(snap: SealedSnapshot): AsyncIterable<Chunk | FileRejection>;
}

/** 块序 = 清单中文件序 + 块序号(§6.2)。入口先 verifySnapshot。 */
export function createChunker(deps: {
  fs: FsPort;
  /** 兼容旧调用方;解析参数一律取清单 sources[].parse(parseParamsOf),不读这里的配置。 */
  sources?: readonly ChunkSourceCfg[];
}): Chunker {
  return {
    async *chunk(snap: SealedSnapshot): AsyncGenerator<Chunk | FileRejection> {
      const onDisk = await verifySnapshot(snap.dir, deps.fs);
      const m = snap.manifest;
      // 传入的快照对象必须就是磁盘上通过核对的那一份(清单摘要一致),否则 fail closed
      if (onDisk.manifest_sha256 !== m.manifest_sha256 || onDisk.snapshot_id !== m.snapshot_id) {
        throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'handle_manifest' });
      }
      for (const f of m.files) {
        const src = parseParamsOf(m, f.source_id);
        const bytes = await snap.readVerified(f.path);
        try {
          for (const c of chunkFile(
            m.snapshot_id,
            f.path,
            f.frozen_sha256,
            f.format,
            bytes,
            src,
            // 声明会进模型请求:取刚从磁盘核对过的清单,不取句柄(上面只比了摘要字段)
            // MUTATION-ANCHOR: M-SUBJ-CHUNK(不带 -> 抽取请求里没有声明)
            subjectOf(onDisk, f.source_id),
          ))
            yield c;
        } catch (e) {
          if (e instanceof ParseReject) {
            yield { kind: 'file_rejected', file: f.path, reason: e.reason };
            continue;
          }
          throw e;
        }
      }
    },
  };
}

function ids(snapshotId: string, file: string, fileSha: string, locator: unknown): string {
  return sha256Hex(`${snapshotId}\0${file}\0${fileSha}\0${canonicalJson(locator)}`).slice(0, 32);
}

export function chunkFile(
  snapshotId: string,
  file: string,
  fileSha: string,
  format: Format,
  bytes: Uint8Array,
  src: ChunkSourceCfg,
  /** 来源在清单里封存的主体声明(§29);只随 markdown / text 块带出,不影响切块与 `chunk_id`。 */
  subject?: SourceSubject,
): Chunk[] {
  if (format === 'markdown' || format === 'text') {
    const { text, table } = decodeWithTable(bytes);
    return mdBlocks(text, format === 'markdown').map((b) => {
      const stable =
        `${b.headings.join('\x1f')}#${b.occurrence}` + (b.sub !== undefined ? `.${b.sub}` : '');
      const blockId = sha256Hex(`${file}\0${stable}`).slice(0, 32);
      const body = text.slice(b.start, b.end);
      const span = { start: table[b.start] as number, end: table[b.end] as number };
      return {
        chunk_id: ids(snapshotId, file, fileSha, { kind: 'md', start: span.start, end: span.end }),
        source_block_id: blockId,
        file,
        file_sha256: fileSha,
        format,
        span,
        text: body,
        context: { headings: b.headings },
        blocks: [{ source_block_id: blockId, stable_key: stable, text_sha256: sha256Hex(body) }],
        ...(subject !== undefined ? { source_subject: subject } : {}),
      };
    });
  }
  const cfg: StructCfg = {
    format: format as 'json' | 'csv',
    duplicate_key: src.duplicate_key,
    csv: src.csv,
    json: src.json,
  };
  const hasKeyConfig =
    format === 'json' ? cfg.json.key_pointer !== undefined : cfg.csv.key_column !== undefined;
  const parsed = parseStructured(bytes, cfg);
  return packRecords(parsed, file, cfg.format, cfg, hasKeyConfig).map((d) => {
    const fieldsOut = d.fields;
    const first = d.blocks[0];
    return {
      chunk_id: ids(snapshotId, file, fileSha, { ...d.locator }),
      source_block_id: (first as { source_block_id: string }).source_block_id,
      file,
      file_sha256: fileSha,
      format,
      span: d.span,
      text: d.text,
      context: {
        ...(parsed.header ? { header: parsed.header } : {}),
        ...(d.record_key !== undefined ? { record_key: d.record_key } : {}),
      },
      ...(d.partial ? { partial: true } : {}),
      fields: fieldsOut,
      blocks: d.blocks,
      records: d.records,
    };
  });
}
