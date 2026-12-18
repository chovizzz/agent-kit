/**
 * 冻结对集的读取与互核(CONTRACT §16.13;从 `eval-judge.ts` 原样搬出,行为不变):只依赖只读所需的两个宿主成员,
 * 不引组合根 / 适配器层——`kw eval-judge --estimate`(§19.25)的窄入口要复用它而不拖入真发送装配。
 */
import { digestOf, parseFreeze, parsePairs, assertContractScale } from '../eval/judge-pairs.js';
import type { Freeze, JudgePair } from '../eval/judge-pairs.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { CliHost } from './host.js';

const bad = (reason: string): never => {
  throw new KwError('E_EVAL_JUDGE_PAIRS', { reason });
};

async function readFrozen(
  host: Pick<CliHost, 'fs' | 'fixtureRoot'>,
  name: string,
): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(host.fs, `${host.fixtureRoot}/judge-quality/${name}`);
  } catch {
    return bad(`unreadable:${name}`);
  }
  return b ?? bad(`missing:${name}`);
}

/** 读冻结对集:FREEZE.json、PAIRS.sha256、pairs.json 三者互相核对;任何不符 -> E_EVAL_JUDGE_PAIRS(在构造适配器之前)。 */
export async function loadFrozenPairs(
  host: Pick<CliHost, 'fs' | 'fixtureRoot'>,
): Promise<{ freeze: Freeze; pairs: JudgePair[] }> {
  const freeze = parseFreeze(await readFrozen(host, 'FREEZE.json'));
  const digests = new TextDecoder().decode(await readFrozen(host, 'PAIRS.sha256'));
  if (digestOf(digests, 'pairs.json') !== freeze.pairs_sha256) bad('digest_file_mismatch');
  const pairs = parsePairs(await readFrozen(host, 'pairs.json'), freeze.pairs_sha256);
  assertContractScale(pairs);
  return { freeze, pairs };
}
