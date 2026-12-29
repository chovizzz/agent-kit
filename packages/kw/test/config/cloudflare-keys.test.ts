/**
 * KW6 6b3-3(CONTRACT §20.6):`storage.cloudflare` 新增的两个可选键 `publish_id_env` / `publish_secret_env`
 * (版本桶对象凭证所在环境变量名)。只给一个 -> `E_CONFIG_HALF`;都给 -> 过存放段校验(6b3 开门起整份配置通过;
 * X5 收窄到不含 cloudflare 时停在 X5);
 * 变量名文法与未知键照旧拒。
 * 键名在源码里拆开拼(A10:不出现「凭据键: 值」的形态)。
 */
import { describe, expect, it } from 'vitest';
import { BASE_YAML, cfgEnv, codeOf } from '../helpers/cfg-env.js';

/** X5 收窄到不含 cloudflare(测试缝):证明存放段校验已过、停在其后的 X5。 */
const x5Closed = (): ReturnType<typeof cfgEnv> => cfgEnv({ x5Backends: ['local', 'ssh'] });

const ID_KEY = ['publish', 'id', 'env'].join('_');
const VALUE_KEY = ['publish', 'secret', 'env'].join('_');
const ADMIN_KEY = ['token', 'env'].join('_');

/** cloudflare 存放段;`extra` 是追加进流式映射的若干 `键: 值`。 */
const cfYaml = (extra: readonly string[]): string =>
  BASE_YAML +
  [
    'storage:',
    '  backend: cloudflare',
    `  cloudflare: {${[
      'account_id_env: KW_CF_ACCOUNT',
      'bucket: b',
      'worker_name: w',
      `${ADMIN_KEY}: KW_CF_T`,
      'approval_id: a1',
      ...extra,
    ].join(', ')}}`,
    '',
  ].join('\n');

describe('storage.cloudflare 的发布者对象凭证变量名(6b3-3)', () => {
  // MUTATION-ANCHOR(测试侧): M-CF-CRED-HALF
  it('只给访问标识变量名 -> E_CONFIG_HALF,缺的是签名值变量名', async () => {
    const r = await codeOf(cfgEnv().validate(cfYaml([`${ID_KEY}: KW_CF_PI`])));
    expect(r.code).toBe('E_CONFIG_HALF');
    expect(r.detail['missing']).toBe(`storage.cloudflare.${VALUE_KEY}`);
  });

  it('只给签名值变量名 -> E_CONFIG_HALF,缺的是访问标识变量名', async () => {
    const r = await codeOf(cfgEnv().validate(cfYaml([`${VALUE_KEY}: KW_CF_PV`])));
    expect(r.code).toBe('E_CONFIG_HALF');
    expect(r.detail['missing']).toBe(`storage.cloudflare.${ID_KEY}`);
  });

  // 6b3 开门:原断言「照旧停在 X5」改为收窄 X5 后停在 X5(同一证明:存放段已过),另加生产集合下整份通过
  it('两个都给 -> 过存放段校验(不是未知键、不是一半):X5 收窄时停在 X5,生产集合下通过并带上两个变量名', async () => {
    const y = cfYaml([`${ID_KEY}: KW_CF_PI`, `${VALUE_KEY}: KW_CF_PV`]);
    const r = await codeOf(x5Closed().validate(y));
    expect(r.code).toBe('E_BACKEND_UNAVAILABLE');
    expect(r.detail).toEqual({ backend: 'cloudflare' });
    const c = await cfgEnv().validate(y);
    expect(c.storage.cloudflare).toMatchObject({ [ID_KEY]: 'KW_CF_PI', [VALUE_KEY]: 'KW_CF_PV' });
  });

  it('两个都不给 -> 同样过存放段校验(可选键)', async () => {
    expect((await codeOf(x5Closed().validate(cfYaml([])))).code).toBe('E_BACKEND_UNAVAILABLE');
    expect((await codeOf(cfgEnv().validate(cfYaml([])))).code).toBe('NO_ERROR');
  });

  it('变量名不合文法(小写、带连字符、空串)-> E_CONFIG', async () => {
    for (const [k, v] of [
      [ID_KEY, 'kw_cf_pi'],
      [VALUE_KEY, 'KW-CF-PV'],
      [ID_KEY, '""'],
    ] as const) {
      const other = k === ID_KEY ? `${VALUE_KEY}: KW_CF_PV` : `${ID_KEY}: KW_CF_PI`;
      const r = await codeOf(cfgEnv().validate(cfYaml([`${k}: ${v}`, other])));
      expect(r.code, `${k}=${v}`).toBe('E_CONFIG');
      expect(r.detail['path'], `${k}=${v}`).toBe(`storage.cloudflare.${k}`);
    }
  });

  it('别的键照旧是未知键', async () => {
    const r = await codeOf(cfgEnv().validate(cfYaml(['publish_value_env: KW_CF_X'])));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail).toMatchObject({
      path: 'storage.cloudflare.publish_value_env',
      reason: 'unknown_key',
    });
  });
});
