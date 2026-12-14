/**
 * 子进程端口(CONTRACT §16.8):只做「以固定 argv / env / cwd 启动一次可执行文件,stdin 写入文本,读回有界 stdout」。
 * 真实现只在 `adapters/cli-runner.ts`(唯一引 child_process 的文件)。端口不含 shell、不含继承环境:env 由调用方完整给出。
 */
export type ProcessSpec = {
  file: string;
  args: readonly string[];
  cwd: string;
  /** 完整环境(不继承 process.env)。 */
  env: Readonly<Record<string, string>>;
  stdin: string;
  maxStdoutBytes: number;
};

export type ProcessOutcome =
  | { kind: 'exited'; code: number; stdout: Uint8Array }
  | { kind: 'aborted' }
  | { kind: 'output_too_large' }
  | { kind: 'spawn_failed' };

export interface ProcessRunner {
  /** 不抛业务错;stderr 一律丢弃(不进结果、不进日志)。 */
  run(spec: ProcessSpec, signal: AbortSignal): Promise<ProcessOutcome>;
}
