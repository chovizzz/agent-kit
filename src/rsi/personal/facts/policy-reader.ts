/**
 * `PolicyReader` 的生产适配器(D3d Seg C;W0-40 第 9 条)。三项与 `GrowthReaders.config` 同源(`resolveAutoConfig` + 确认状态):
 *  - `config_valid` = `[rsi.auto]` 解析为 `ok`(`absent` / `invalid` 都不是有效配置);
 *  - `enabled` = 解析结果 `enabled === true`(非 `ok` 恒假);
 *  - `authorized` = 现读的确认状态(`confirmed()`)。
 * 每次调用现读、不缓存;读失败原样抛(不返回默认值)。
 */
import type { RsiAutoConfig } from '../../auto-config.js';
import type { PolicyReader } from './facts-ports.js';

export interface PolicySources {
  autoConfig(): RsiAutoConfig;
  confirmed(): Promise<boolean>;
}

export function makePolicyReader(d: PolicySources): PolicyReader {
  return {
    async read() {
      const a = d.autoConfig();
      const authorized = await d.confirmed();
      if (typeof authorized !== 'boolean') throw new Error('policy: confirmed not boolean');
      return {
        config_valid: a.status === 'ok',
        enabled: a.status === 'ok' && a.enabled,
        authorized,
      };
    },
  };
}
