/**
 * 冻结对集的读取与互核(CONTRACT §16.13;从 `eval-judge.ts` 原样搬出,行为不变):只依赖只读所需的两个宿主成员,
 * 不引组合根 / 适配器层——`kw eval-judge --estimate`(§19.25)的窄入口要复用它而不拖入真发送装配。
 */
import {
  assertContractScale,
  assertSubjectCoverage,
  digestOf,
  parseFreeze,
  parsePairs,
} from '../eval/judge-pairs.js';
import type { Freeze, JudgePair } from '../eval/judge-pairs.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { CliHost } from './host.js';
import { judgePromptOf } from '../model/judge.js';

const bad = (reason: string): never => {
  throw new KwError('E_EVAL_JUDGE_PAIRS', { reason });
};

async function readFrozen(
  host: Pick<CliHost, 'fs' | 'fixtureRoot'>,
  dir: string,
  name: string,
): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(host.fs, `${host.fixtureRoot}/${dir}/${name}`);
  } catch {
    return bad(`unreadable:${name}`);
  }
  return b ?? bad(`missing:${name}`);
}

/** 两份冻结对集各自的目录:没有主体声明的配置用第一份,至少一个来源声明了主体的配置用第二份(CONTRACT §29)。 */
const PAIR_DIRS = { plain: 'judge-quality', subject: 'judge-quality-subject' } as const;

/** 读冻结对集:FREEZE.json、PAIRS.sha256、pairs.json 三者互相核对;任何不符 -> E_EVAL_JUDGE_PAIRS(在构造适配器之前)。 */
export async function loadFrozenPairs(
  host: Pick<CliHost, 'fs' | 'fixtureRoot'>,
  /** 配置里至少一个来源声明了主体(`declaresSubject(配置来源)`)。 */
  subject = false,
): Promise<{ freeze: Freeze; pairs: JudgePair[] }> {
  const dir = subject ? PAIR_DIRS.subject : PAIR_DIRS.plain;
  const freeze = parseFreeze(await readFrozen(host, dir, 'FREEZE.json'));
  // 主体对集必须是为当前这版提示词冻结的;没有声明的那份沿用既有核对(质量闸比较版本),行为不变
  // MUTATION-ANCHOR: M-SUBJ-PAIRS-VERSION(去掉 -> 主体对集与主体提示词版本脱钩)
  if (subject && freeze.judge_prompt_version !== judgePromptOf(true).version)
    bad('freeze_prompt_version');
  const digests = new TextDecoder().decode(await readFrozen(host, dir, 'PAIRS.sha256'));
  if (digestOf(digests, 'pairs.json') !== freeze.pairs_sha256) bad('digest_file_mismatch');
  const pairs = parsePairs(await readFrozen(host, dir, 'pairs.json'), freeze.pairs_sha256, subject);
  assertContractScale(pairs);
  if (subject) assertSubjectCoverage(pairs);
  return { freeze, pairs };
}
