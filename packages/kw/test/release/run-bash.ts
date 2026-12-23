import { existsSync } from 'node:fs';
import { LAUNCH_SHELL_CANDIDATES, spawnForLaunchTest } from '../helpers/real-process.js';

/** 工作流 `run:` 的缺省 shell 在 ubuntu runner 上是 `bash --noprofile --norc -eo pipefail`;这里同样调用。 */
export const BASH = LAUNCH_SHELL_CANDIDATES.filter((f) => f.endsWith('/bash')).find((f) =>
  existsSync(f),
);

export type BashResult = { code: number | null; out: string; err: string };

/** 以 GitHub Actions 的缺省 bash 选项执行一段脚本;环境只有给定的变量(外加 PATH)。 */
export function runBash(
  script: string,
  env: Record<string, string>,
  cwd?: string,
): Promise<BashResult> {
  if (BASH === undefined) throw new Error('runBash: no bash in the fixed launch-test table');
  const c = spawnForLaunchTest(BASH, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(cwd === undefined ? {} : { cwd }),
  });
  let out = '';
  let err = '';
  c.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  c.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, out, err })));
}
