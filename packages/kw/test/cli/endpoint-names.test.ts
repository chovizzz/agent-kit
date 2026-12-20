import { describe, expect, it } from 'vitest';
import { assertEndpointEnvNames } from '../../src/cli/endpoint-names.js';
import { assembleRealBuild } from '../../src/cli/real-gate.js';
import type { CliHost } from '../../src/cli/host.js';
import { KwError } from '../../src/ports/errors.js';

/**
 * `assertEndpointEnvNames`(KW5 W6):端点 / 密钥变量名的读取前检查,口径与 `cli/real-gate.ts` 的 `assembleReal` 前半一致(同一张名字表;real 闸的拒绝集 ⊆ 本函数拒绝集),
 * 另拒合成 pin 前缀、工具提交变量与配置路径变量。纯函数,不读环境。
 */
const cfgOf = (endpoint_env: string | undefined, api_key_env: string | undefined) =>
  ({ model: { endpoint_env, api_key_env } }) as never;
const reason = (e: string | undefined, k: string | undefined): string => {
  try {
    assertEndpointEnvNames(cfgOf(e, k));
    return 'OK';
  } catch (x) {
    if (!(x instanceof KwError)) throw x;
    return String(x.detail['reason']);
  }
};
const KEYN = ['KW_TEST', 'API', 'KEY'].join('_');

describe('端点变量名检查', () => {
  it.each([
    ['KW_LLM_ENDPOINT', KEYN],
    [undefined, KEYN],
    ['KW_A1_B2_ENDPOINT', undefined],
  ])('合法 %s / %s -> 通过', (e, k) => {
    expect(reason(e, k)).toBe('OK');
  });
  it.each([
    ['与密钥变量同名', 'KW_X_ENDPOINT', 'KW_X_ENDPOINT', 'aliases_key'],
    ['占用真语料 pin 前缀', 'KW_REAL_PIN_X_ENDPOINT', KEYN, 'aliases_key'],
    ['占用合成 pin 前缀', 'KW_SYNTH_PIN_X_ENDPOINT', KEYN, 'aliases_key'],
    ['密钥变量占用合成 pin 前缀', 'KW_LLM_ENDPOINT', 'KW_SYNTH_PIN_BUDGET', 'aliases_key'],
    ['占用工具提交变量', 'KW_TOOL_COMMIT_SHA', KEYN, 'aliases_key'],
    ['占用配置路径变量', 'KW_CONFIG', KEYN, 'aliases_key'],
    ['不在 KW 命名空间', 'DATABASE_URL', KEYN, 'endpoint_env_name'],
    ['不以 _ENDPOINT 结尾', 'KW_LLM_URL', KEYN, 'endpoint_env_name'],
    ['含敏感词(命名空间内)', 'KW_AUTH_ENDPOINT', KEYN, 'endpoint_env_name'],
    ['含敏感词(token)', 'KW_MY_TOKEN_ENDPOINT', KEYN, 'endpoint_env_name'],
  ])('%s -> %s', (_n, e, k, why) => {
    expect(reason(e, k)).toBe(why);
  });
});

/** real 闸(`assembleReal` 前半)对同一张名字表的拒绝:变量名检查在读任何环境之前,所以最小宿主就够;其后的 pins 错误不属于名字检查。 */
async function realReason(e: string | undefined, k: string | undefined): Promise<string> {
  const host = { env: {} } as unknown as CliHost;
  try {
    await assembleRealBuild(host, cfgOf(e, k), '/c', () => 'built');
    return 'OK';
  } catch (x) {
    if (!(x instanceof KwError)) throw x;
    return x.code === 'E_CONFIG' ? String(x.detail['reason']) : 'OK';
  }
}

describe('与 real 闸同口径(real 闸的名字拒绝集 ⊆ 本函数拒绝集,且原因一致)', () => {
  const table: Array<[string | undefined, string | undefined]> = [
    ['KW_LLM_ENDPOINT', KEYN],
    ['KW_X_ENDPOINT', 'KW_X_ENDPOINT'],
    ['KW_REAL_PIN_X_ENDPOINT', KEYN],
    ['KW_LLM_ENDPOINT', 'KW_REAL_PIN_LOCK'],
    ['DATABASE_URL', KEYN],
    ['KW_LLM_URL', KEYN],
    ['KW_AUTH_ENDPOINT', KEYN],
    ['KW_MY_TOKEN_ENDPOINT', KEYN],
    ['KW_PASS_ENDPOINT', KEYN],
    [undefined, KEYN],
  ];
  it.each(table)('端点 %s / 密钥 %s', async (e, k) => {
    const real = await realReason(e, k);
    if (real !== 'OK') expect(reason(e, k)).toBe(real);
    // 不允许本函数比 real 闸更松
    if (real === 'OK' && reason(e, k) !== 'OK')
      expect(['aliases_key', 'endpoint_env_name']).toContain(reason(e, k));
  });
});
