/**
 * 本机钥匙串的窄端口(CONTRACT §20.11 查询令牌的钥匙串来源;KW6 6b3-4)。只有「读一项」与「写一项」两个方法,
 * 包系统工具(macOS `security`),经注入的子进程端口(`ports/process.ts`)调用:本文件不引 `child_process`。
 *
 * 不变量(失败时的行为):
 *  - 值**只**经子进程的标准输入交出(`security -i` 读一行命令);argv 里只有固定子命令、服务名与账户名,
 *    不含值(M-SETUP-KEYCHAIN-STDIN)。读时值只从 stdout 回来,stderr 一律丢弃(端口约定)。
 *  - 值的形状固定为 64 位小写十六进制;写入前核,读回不合形状 -> `keychain_value_shape`(不修剪,不当作缺失)。
 *  - 项不存在 -> `read` 返回 null;`security` 对「不存在」的退出码是 44(其余非零退出一律 `keychain_failed`)。
 *  - 工具启动不了(未装、路径不对)-> `keychain_tool_missing`;本平台没有可用的钥匙串由组合根给 null 端口表示,
 *    调用方报 `keychain_unavailable`。错误只带这几个枚举词,不带工具输出、服务名、账户名或值。
 *  - 写入是否生效以随后的 `read` 为准(`security -i` 的退出码不保证反映内部命令的成败),调用方先存后读回再登记。
 *  - 每次调用有时限(钥匙串被锁时工具会等界面解锁):到时中止,`keychain_failed`。
 */
import type { ProcessRunner } from '../ports/process.js';

/** 钥匙串里的一项:服务名与账户名都是非密的固定形状(进 argv)。 */
export type KeychainItem = { readonly service: string; readonly account: string };

export interface Keychain {
  /** 不存在 -> null。其余失败抛 `KeychainError`。 */
  read(item: KeychainItem): Promise<string | null>;
  /** `create` = 只新建;`replace` = 新建或覆盖。生效与否以随后的 `read` 为准。 */
  write(item: KeychainItem, value: string, mode: 'create' | 'replace'): Promise<void>;
}

export type KeychainReason =
  'keychain_tool_missing' | 'keychain_failed' | 'keychain_value_shape' | 'keychain_item_shape';

export class KeychainError extends Error {
  constructor(readonly reason: KeychainReason) {
    super(reason);
    this.name = 'KeychainError';
  }
}

/** 值的唯一合法形状(32 字节随机值的十六进制;与 Worker 的 Bearer 文法同口径)。 */
export const KEYCHAIN_VALUE = /^[0-9a-f]{64}$/;
/** 服务名与账户名:进 argv 与 `security -i` 的命令行,只许不需要转义的字符。 */
const ITEM_PART = /^[a-z0-9][a-z0-9.:_-]{0,127}$/;
/** 系统工具的绝对路径(不经 PATH 查找)。 */
export const SECURITY_TOOL = '/usr/bin/security';
/** `security` 对「找不到该项」的退出码。 */
const NOT_FOUND_EXIT = 44;
const CALL_TIMEOUT_MS = 60_000;
const MAX_STDOUT = 4096;

function assertItem(item: KeychainItem): void {
  if (!ITEM_PART.test(item.service) || !ITEM_PART.test(item.account))
    throw new KeychainError('keychain_item_shape');
}

/**
 * macOS 钥匙串(`security`)。`env` 只给 HOME(工具按它找用户的钥匙串列表),不继承宿主环境。
 * `timeoutMs` 只供测试缩短。
 */
export function macKeychain(d: {
  runner: ProcessRunner;
  homeDir: string;
  timeoutMs?: number;
}): Keychain {
  const run = async (args: readonly string[], stdin: string) => {
    const abort = new AbortController();
    // MUTATION-ANCHOR: M-SETUP-KEYCHAIN-TIMEOUT
    const timer = setTimeout(() => abort.abort(), d.timeoutMs ?? CALL_TIMEOUT_MS);
    try {
      return await d.runner.run(
        {
          file: SECURITY_TOOL,
          args,
          cwd: '/',
          env: { HOME: d.homeDir },
          stdin,
          maxStdoutBytes: MAX_STDOUT,
        },
        abort.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async read(item) {
      assertItem(item);
      const r = await run(
        ['find-generic-password', '-s', item.service, '-a', item.account, '-w'],
        '',
      );
      if (r.kind === 'spawn_failed') throw new KeychainError('keychain_tool_missing');
      if (r.kind === 'output_too_large') throw new KeychainError('keychain_value_shape');
      if (r.kind !== 'exited') throw new KeychainError('keychain_failed');
      if (r.code === NOT_FOUND_EXIT) return null;
      if (r.code !== 0) throw new KeychainError('keychain_failed');
      const text = new TextDecoder('utf-8', { fatal: false }).decode(r.stdout);
      // 工具在值后面恰好加一个换行;别的空白不修剪
      const value = text.endsWith('\n') ? text.slice(0, -1) : text;
      if (!KEYCHAIN_VALUE.test(value)) throw new KeychainError('keychain_value_shape');
      return value;
    },
    async write(item, value, mode) {
      assertItem(item);
      if (!KEYCHAIN_VALUE.test(value)) throw new KeychainError('keychain_value_shape');
      const update = mode === 'replace' ? ' -U' : '';
      // MUTATION-ANCHOR: M-SETUP-KEYCHAIN-STDIN
      const line = `add-generic-password${update} -s ${item.service} -a ${item.account} -w ${value}\n`;
      const r = await run(['-i'], line);
      if (r.kind === 'spawn_failed') throw new KeychainError('keychain_tool_missing');
      if (r.kind !== 'exited' || r.code !== 0) throw new KeychainError('keychain_failed');
    },
  };
}
