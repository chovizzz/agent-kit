/**
 * 入口代数的**只读**读取(D3d,W0-40 第 6 条):`EnvReader.marks.resetGen` 的真实来源 = `.state/rsi/entry-gen.json`(`{schema_version:1, gen}`,写者是 `canary/state-port.ts` 的 `EntryMarks.bump`)。
 * 本文件只读(不 import 写出口):文件缺失 = 0(入口从未发生);不合规 / 损坏 → 抛 `state_invalid`(fail-closed,调用方按 `unreadable` 处置,不当作 0)。
 */
import { z } from 'zod';
import type { IoContext } from '../../../io/paths.js';
import { readRsiFixed } from '../../services/attribution.js';
import { RsiFailClosedError } from '../../types.js';

const EntryGenDocSchema = z.strictObject({
  schema_version: z.literal(1),
  gen: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export async function readEntryGen(io: IoContext): Promise<number> {
  const r = await readRsiFixed(io, 'entry-gen.json', 1024 * 1024);
  if (r.kind === 'missing') return 0;
  let json: unknown;
  try {
    json = JSON.parse(r.bytes.toString('utf8'));
  } catch {
    throw new RsiFailClosedError('state_invalid');
  }
  const p = EntryGenDocSchema.safeParse(json);
  if (!p.success) throw new RsiFailClosedError('state_invalid');
  return p.data.gen;
}
