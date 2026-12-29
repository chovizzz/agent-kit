import type { BoundEvidence } from '../../src/evidence/bind.js';
import { indexGuardFile } from '../../src/evidence/guard-window.js';
import type { StatedContext } from '../../src/evidence/stated.js';
import { utf8 } from '../../src/util/hash.js';
import { normalizeText } from '../../src/util/norm.js';
import { SNAP_DATE } from './world.js';

const bytesOf = (s: string): number => utf8(s).length;

/** 直接造一条绑定结果:`quote` 须在 `text` 里恰好出现一次。 */
export function boundIn(
  text: string,
  quote: string,
  value: string,
  over: Partial<BoundEvidence> = {},
): BoundEvidence {
  const at = text.indexOf(quote);
  if (at === -1 || text.includes(quote, at + 1)) throw new Error(`quote not unique: ${quote}`);
  const start = bytesOf(text.slice(0, at));
  return {
    evidence: {
      snapshot_id: 's',
      file: 'docs/a.md',
      file_sha256: '0'.repeat(64),
      chunk_id: 'c',
      source_block_id: 'b',
      locator: { kind: 'md', start, end: start + bytesOf(quote) },
      quote_sha256: '0'.repeat(64),
      evidence_id: 'e',
    },
    quote,
    entity_type: 'task',
    entity_key: 'k:alpha',
    attribute: 'status',
    value,
    value_norm: normalizeText(value),
    statement: 'synthetic statement',
    statement_type: 'status',
    scope: '',
    scope_claimed: false,
    source_scope: '',
    authority: 50,
    effective_claimed: false,
    supersede_edge_rejected: false,
    chunk_text: text,
    ...over,
  };
}

export const statedCtx = (
  text: string,
  o: { format?: 'markdown' | 'text'; date?: string } = {},
): StatedContext => ({
  index: indexGuardFile(utf8(text), o.format ?? 'markdown'),
  snapshot_date: o.date ?? SNAP_DATE,
});
