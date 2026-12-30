import { join } from 'node:path';
import { httpWireVersion } from '../../src/adapters/registry.js';
import { loadFrozenPairs } from '../../src/cli/eval-judge.js';
import type { CliHost } from '../../src/cli/host.js';
import { splitEndpoint } from '../../src/util/endpoint.js';
import { sha256Hex } from '../../src/util/hash.js';
import { TOOL_VERSION } from '../../src/util/versions.js';
import { ENDPOINT } from '../real-corpus/env.js';
import { EXAMPLES_DIR, readExamples } from './cli-env.js';
import type { Base } from './real-eval-env.js';

/** 冻结对集放进内存文件系统,质量报告与本次运行身份逐项一致:闸里的质量前置按真对集核。 */
export async function sealQuality(b: Base): Promise<void> {
  const { s, cfg } = b;
  for (const [rel, bytes] of readExamples(join(EXAMPLES_DIR, 'judge-quality')))
    s.mem.writeFile(`/fx/judge-quality/${rel}`, bytes);
  const { freeze, pairs } = await loadFrozenPairs({
    fs: s.mem,
    fixtureRoot: '/fx',
  } as unknown as CliHost);
  const rc = cfg.egress.real_corpus as {
    judge_quality_report: { tool_version: string; prompt_version: string };
  };
  rc.judge_quality_report.tool_version = TOOL_VERSION;
  rc.judge_quality_report.prompt_version = freeze.judge_prompt_version;
  const n = (label: string): number => pairs.filter((p) => p.label === label).length;
  s.writeQuality({
    adapter: 'gateway',
    model: 'm-v',
    wire_version: httpWireVersion('gateway', undefined),
    endpoint_origin_sha256: sha256Hex(splitEndpoint(ENDPOINT)?.origin ?? ''),
    pairs_sha256: freeze.pairs_sha256,
    prompt_version: freeze.judge_prompt_version,
    thresholds: freeze.thresholds,
    n_unsupported: n('unsupported'),
    n_supported: n('supported'),
    missed: 0,
    false_rejected: 0,
    recall: 1,
    false_reject: 0,
    verdict: 'PASS',
  });
}
